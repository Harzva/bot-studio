'use strict';

const path = require('node:path');

function registerDshAndMiscIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  const ipcMain = deps.ipcMain || mainCtx.ipcMain;
  const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));
  const APP_ROOT = mainCtx.__dirname || path.resolve(__dirname, '..', '..');

  const hudOwner = action => (event, input) => {
    const hud = mainCtx.mcpActivityHud;
    if (!hud) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
    if (!hud.isOwnerSender(event)) return { ok: false, code: 'MCP_HUD_FORBIDDEN' };
    mainCtx.assertExecutionOpen();
    return action(hud, input);
  };
  handle('mcp-hud:status', hudOwner(hud => hud.status()));
  handle('mcp-hud:set-enabled', hudOwner((hud, enabled) => hud.setEnabled(enabled)));
  // A late "show" from stale settings must never re-enable an opted-out window.
  handle('mcp-hud:show', hudOwner((hud, options) => hud.isEnabled()
    ? hud.show({ expand: options?.expand === true })
    : { ok: false, code: 'MCP_HUD_DISABLED' }));

  function hubIpc(method) {
      return async (event, ...args) => {
        try { return await method(event, ...args); }
        catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(error.code) ? error.code : 'DSH_HUB_FAILED';
          return { ok: false, code, message: /^(?:DSH_HUB_|PLUGIN_|PROFILE_|STALE_REVISION$|ABORTED$)/.test(code)
            ? String(error.message).slice(0, 500) : '插件操作未完成，请核对后重试。' };
        }
      };
    }
  function sharedWorkbenchIpc(method) {
      return async (_event, botId, argument) => {
        try { return { ok: true, ...await method(mainCtx.sharedDshWorkbenchHost(), botId, argument) }; }
        catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
            ? error.code : 'DSH2AGENT_ACTION_FAILED';
          return { ok: false, code };
        }
      };
    }
  handle('shared-dsh-workbench:catalog', sharedWorkbenchIpc((host, id) => host.catalog(id)));
  handle('shared-dsh-workbench:bind', sharedWorkbenchIpc((host, id, provider) => host.bind(id, provider)));
  handle('shared-dsh-workbench:view', sharedWorkbenchIpc(async (host, id) => ({ workbench: await host.connect(id).list() })));
  handle('shared-dsh-workbench:invoke', sharedWorkbenchIpc(async (host, id, input) => ({ receipt: await host.connect(id).invoke(input) })));
  handle('shared-dsh-workbench:status', sharedWorkbenchIpc((host, id, requestId) => ({ receipt: host.connect(id).status(requestId) })));
  handle('dsh-hub:state', hubIpc(async (event, botId) => {
      const owner = mainCtx.dshHubOwnerContext(event, botId);
      return { ok: true, botId, state: await mainCtx.dshHubService.request(botId, 'state', {}, owner) };
    }));
  handle('dsh-hub:preference', hubIpc((event, botId) => {
      mainCtx.dshHubOwnerContext(event, botId);
      return { ok: true, botId, preference: mainCtx.dshHubService.getPreference(botId) };
    }));
  handle('dsh-hub:set-preference', hubIpc((event, botId, input) => {
      mainCtx.dshHubOwnerContext(event, botId, true);
      if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
          Object.keys(input).some(key => key !== 'enabled' && key !== 'expectedRevision')) {
        throw Object.assign(new Error('插件安装偏好格式无效。'), { code: 'DSH_HUB_INVALID' });
      }
      return { ok: true, botId, preference: mainCtx.dshHubService.setAutoInstall(botId, input.enabled, input.expectedRevision) };
    }));
  handle('dsh-hub:remove', hubIpc(async (event, botId, artifactId) => {
      const owner = mainCtx.dshHubOwnerContext(event, botId, true);
      return { ok: true, botId, result: await mainCtx.dshHubService.request(botId, 'remove', { artifactId }, owner) };
    }));
  handle('dsh-hub:open', hubIpc((event, botId) => {
      const owner = mainCtx.dshHubOwnerContext(event, botId, true);
      return { ok: true, ...mainCtx.dshHubProtocol.open({ botId, ...owner }) };
    }));
  handle('dsh-hub:close', hubIpc((event, url) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || typeof url !== 'string' || url.length > 300) {
        throw Object.assign(new Error('插件视图请求无效。'), { code: 'DSH_HUB_INVALID' });
      }
      return { ok: true, closed: mainCtx.dshHubProtocol?.close(event.sender.id, url) === true };
    }));
  handle('bot-capability:manifest', async (_event, botId, options = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const binding = mainCtx.executorBindingFromBot(bot);
        const l2Settings = mainCtx.normalizeDeepSeekL2BotSettings(bot.deepseekL2);
        const fallbackInventory = mainCtx.buildCatalogFallbackInventory(bot);
        let inventory = fallbackInventory;
        if (binding.executorId === 'dsh' && !options?.instanceId) {
          try {
            const dshInventory = await mainCtx.inspectDshCapabilities(mainCtx.dshControllerRuntimeOptions(bot));
            const mergedCaps = Array.from(new Set([
              ...(Array.isArray(dshInventory?.capabilities) ? dshInventory.capabilities : []),
              ...(Array.isArray(fallbackInventory.capabilities) ? fallbackInventory.capabilities : []),
            ]));
            inventory = { ...dshInventory, capabilities: mergedCaps };
          } catch (err) {
            if (err?.code !== 'DSH_PROFILE_REQUIRED' && err?.code !== 'PROFILE_NOT_FOUND' && err?.code !== 'ENOENT') {
              return { ok: false, code: err?.code || 'CAPABILITY_MANIFEST_FAILED', message: mainCtx.redactSecrets(err?.message || '读取能力清单失败。') };
            }
          }
        }
        const installChannels = {};
        if (l2Settings.enabledTools.deepseek_web_search || l2Settings.enabledTools.v1_tools_search) installChannels.l2_search = 'host-injected';
        if (l2Settings.enabledTools.deepseek_read_url || l2Settings.enabledTools.v1_tools_fetch) installChannels.l2_fetch = 'host-injected';
        const manifest = mainCtx.projectBotCapabilityManifest({
          bot,
          inventory,
          installChannels,
          instanceId: options?.instanceId || null,
        });
        const credentialStatus = mainCtx.getDeepSeekL2KeyResolver().inspectStatus({ profileId: l2Settings.profileId, bot });
        return { ok: true, botId, manifest, deepseekL2: { settings: l2Settings, credentialStatus } };
      } catch (error) {
        return { ok: false, code: error?.code || 'CAPABILITY_MANIFEST_FAILED', message: mainCtx.redactSecrets(error?.message || '读取能力清单失败。') };
      }
    });
  handle('dsh-workbench:view', async (_event, botId, options = {}) => {
      const safeInstalledWorkbenches = (targetBot, errorCode = null) => {
        if (!targetBot || errorCode === 'DSH_PLUGIN_FLOW_UNAVAILABLE' || errorCode === 'DSH_INSTANCE_TEXT_ONLY' ||
            options?.instanceId || !mainCtx.dshHubEligible(targetBot) || typeof mainCtx.dshHubService?.listInstalledWorkbenches !== 'function') {
          return [];
        }
        try { return mainCtx.dshHubService.listInstalledWorkbenches(targetBot.id); } catch (_) { return []; }
      };
      try {
        mainCtx.assertExecutionOpen();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        if (bot.id === 'wemika_local_workbench') {
          if (!options || Object.keys(options).length) return { ok: false, code: 'DSH2AGENT_SCOPE_DENIED' };
          const connection = mainCtx.connectDesktopWemika(_event, bot);
          return { ok: true, botId, workbench: await connection.list() };
        }
        const view = await mainCtx.getDshStudioController().getStudioWorkbenchView({
          ...mainCtx.dshControllerRuntimeOptions(bot),
          instanceId: options?.instanceId || null,
        });
        const installedWorkbenches = safeInstalledWorkbenches(bot);
        const wbPanels = mainCtx.projectInstalledWorkbenchesToPanels(installedWorkbenches);
        const baseWorkbench = view?.workbench && typeof view.workbench === 'object' ? view.workbench : { revision: null, panels: [] };
        const basePanels = Array.isArray(baseWorkbench.panels) ? baseWorkbench.panels : [];
        const mergedPanels = wbPanels.length ? [...basePanels, ...wbPanels] : basePanels;
        return {
          ok: true,
          ...view,
          installedWorkbenches,
          workbench: { ...baseWorkbench, panels: mergedPanels },
        };
      } catch (error) {
        if (botId === 'wemika_local_workbench') {
          return { ok: false, code: error?.code || 'WEMIKA_BINDING_INVALID',
            message: mainCtx.redactSecrets(error?.message || '读取本机 WeMika 工作台失败。') };
        }
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        const l2Settings = bot ? mainCtx.normalizeDeepSeekL2BotSettings(bot.deepseekL2) : null;
        const installChannels = {};
        if (l2Settings?.enabledTools?.deepseek_web_search || l2Settings?.enabledTools?.v1_tools_search) installChannels.l2_search = 'host-injected';
        if (l2Settings?.enabledTools?.deepseek_read_url || l2Settings?.enabledTools?.v1_tools_fetch) installChannels.l2_fetch = 'host-injected';
        const fallbackManifest = bot ? mainCtx.projectBotCapabilityManifest({
          bot,
          inventory: mainCtx.buildCatalogFallbackInventory(bot),
          installChannels,
          instanceId: options?.instanceId || null,
        }) : null;
        const errorCode = error?.code || 'DSH_WORKBENCH_VIEW_FAILED';
        const installedWorkbenches = safeInstalledWorkbenches(bot, errorCode);
        const wbPanels = mainCtx.projectInstalledWorkbenchesToPanels(installedWorkbenches);
        return {
          ok: false,
          code: errorCode,
          message: mainCtx.redactSecrets(error?.message || '读取 DSH 工作台失败。'),
          installedWorkbenches,
          ...(wbPanels.length ? { workbench: { revision: null, panels: wbPanels } } : {}),
          ...(fallbackManifest ? { manifest: fallbackManifest } : {}),
        };
      }
    });
  handle('dsh-workbench:action', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return { ok: false, code: 'DSH_REQUEST_INVALID', message: '工作台请求格式无效。' };
        }
        if (Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'DSH_IPC_FUNCTION_FORBIDDEN', message: 'Renderer IPC 不允许传入模型回调。' };
        }
        if (payload.approved === false) {
          return { ok: false, code: 'DSH_WORKBENCH_APPROVAL_CANCELED', canceled: true, message: '工作台操作已取消。' };
        }
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        if (bot.id === 'wemika_local_workbench' || payload.panelId === 'wemika/mac') {
          if (bot.id !== 'wemika_local_workbench') return { ok: false, code: 'DSH2AGENT_SCOPE_DENIED' };
          return await mainCtx.connectDesktopWemika(_event, bot).invoke(payload);
        }
        const result = await mainCtx.getDshStudioController().executeStudioWorkbenchAction({
          ...mainCtx.dshControllerRuntimeOptions(bot),
          workbenchRevision: payload.workbenchRevision,
          panelId: payload.panelId,
          actionId: payload.actionId,
          arguments: payload.arguments ?? {},
          actionNonce: payload.actionNonce,
          approved: payload.approved,
          confirmInHost: payload.confirmInHost,
          instanceId: payload.instanceId || null,
          ipcUntrusted: true,
        });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, code: error?.code || 'DSH_WORKBENCH_ACTION_FAILED', message: mainCtx.redactSecrets(error?.message || '工作台操作失败。') };
      }
    });
  handle('dsh-vertical:inspect', async (_event, botId, options = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const specialization = await mainCtx.getDshStudioController().inspectStudioVertical({
          ...mainCtx.dshControllerRuntimeOptions(bot),
          instanceId: options?.instanceId || null,
          ipcUntrusted: true,
        });
        return { ok: true, botId, specialization };
      } catch (error) {
        return { ok: false, code: error?.code || 'DSH_VERTICAL_INSPECT_FAILED', message: mainCtx.redactSecrets(error?.message || '读取垂直任务契约失败。') };
      }
    });
  handle('dsh-vertical:run', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return { ok: false, code: 'DSH_REQUEST_INVALID', message: '垂直任务请求格式无效。' };
        }
        if (Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许覆写模型调用函数。' };
        }
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const safeInput = payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input) ? payload.input : {};
        const safeAllowedTools = Array.isArray(payload.allowedTools) ? payload.allowedTools : undefined;
        const result = await mainCtx.getDshStudioController().executeStudioVerticalTask({
          ...mainCtx.dshControllerRuntimeOptions(bot),
          taskId: payload.taskId,
          input: safeInput,
          allowedTools: safeAllowedTools,
          instanceId: typeof payload.instanceId === 'string' ? payload.instanceId : null,
          ipcUntrusted: true,
        });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, code: error?.code || 'DSH_VERTICAL_RUN_FAILED', message: mainCtx.redactSecrets(error?.message || '垂直任务执行失败。') };
      }
    });
  handle('deepseek-l2:settings-get', (_event, botId) => {
      try {
        mainCtx.assertExecutionOpen();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const settings = mainCtx.normalizeDeepSeekL2BotSettings(bot.deepseekL2);
        const credentialStatus = mainCtx.getDeepSeekL2KeyResolver().inspectStatus({ profileId: settings.profileId, bot });
        return { ok: true, botId, settings, credentialStatus };
      } catch (error) {
        return { ok: false, code: error?.code || 'DEEPSEEK_L2_SETTINGS_FAILED', message: mainCtx.redactSecrets(error?.message || '读取 DeepSeek L2 设置失败。') };
      }
    });
  handle('deepseek-l2:settings-set', (_event, botId, patch = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return { ok: false, code: 'DEEPSEEK_L2_INVALID', message: 'DeepSeek L2 设置格式无效。' };
        }
        mainCtx.assertNoSecretLiterals(patch, 'deepseek-l2:settings-set');
        const currentSettings = mainCtx.normalizeDeepSeekL2BotSettings(bot.deepseekL2);
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== currentSettings.revision) {
          return { ok: false, code: 'DEEPSEEK_L2_STALE_REVISION', message: 'DeepSeek L2 设置已被修改，请刷新后重试。' };
        }
        if (Object.hasOwn(patch, 'allowedRecipientBotIds') && !Array.isArray(patch.allowedRecipientBotIds)) {
          return { ok: false, code: 'DEEPSEEK_L2_INVALID', message: 'allowedRecipientBotIds 必须是字符串数组。' };
        }
        const nextAllowedRecipients = Object.hasOwn(patch, 'allowedRecipientBotIds')
          ? patch.allowedRecipientBotIds
            .map(item => (typeof item === 'string' ? item.trim() : ''))
            .filter(id => {
              if (!id || id === bot.id || !mainCtx.validBotId(id)) return false;
              const target = mainCtx.botById(id);
              if (!target) return false;
              try { return mainCtx.executorBindingFromBot(target).executorId === 'dsh'; } catch (_) { return false; }
            })
          : currentSettings.allowedRecipientBotIds;
        const nextSettings = mainCtx.normalizeDeepSeekL2BotSettings({
          profileId: Object.hasOwn(patch, 'profileId') ? patch.profileId : currentSettings.profileId,
          enabledTools: {
            ...currentSettings.enabledTools,
            ...(patch.enabledTools && typeof patch.enabledTools === 'object' ? patch.enabledTools : {}),
            ...(Object.hasOwn(patch, 'deepseek_web_search') ? { deepseek_web_search: patch.deepseek_web_search } : {}),
            ...(Object.hasOwn(patch, 'deepseek_read_url') ? { deepseek_read_url: patch.deepseek_read_url } : {}),
            ...(Object.hasOwn(patch, 'v1_tools_search') ? { v1_tools_search: patch.v1_tools_search } : {}),
            ...(Object.hasOwn(patch, 'v1_tools_fetch') ? { v1_tools_fetch: patch.v1_tools_fetch } : {}),
          },
          allowedRecipientBotIds: nextAllowedRecipients,
          revision: currentSettings.revision + 1,
        });
        const saved = mainCtx.commitAgentSettingsState({
          ...mainCtx.currentState,
          bots: mainCtx.currentState.bots.map(row => row === bot ? { ...row, deepseekL2: nextSettings } : row),
        });
        if (!saved.ok) return saved;
        const credentialStatus = mainCtx.getDeepSeekL2KeyResolver().inspectStatus({ profileId: nextSettings.profileId, bot });
        return { ok: true, botId, settings: nextSettings, credentialStatus };
      } catch (error) {
        return { ok: false, code: error?.code || 'DEEPSEEK_L2_SETTINGS_FAILED', message: mainCtx.redactSecrets(error?.message || '保存 DeepSeek L2 设置失败。') };
      }
    });
  handle('codex-dsh-bridge:describe', (_event, botId) => {
      try {
        mainCtx.assertExecutionOpen();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        const bridge = mainCtx.createBotCodexDshBridge(bot);
        return { ok: true, botId, ...bridge.describeCapabilities() };
      } catch (error) {
        return { ok: false, code: error?.code || 'CODEX_DSH_BRIDGE_FAILED', message: mainCtx.redactSecrets(error?.message || '读取跨 Bot 桥接能力失败。') };
      }
    });
  handle('codex-dsh-bridge:invoke', async (_event, botId, toolName, args = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        const bot = mainCtx.validBotId(botId) ? mainCtx.botById(botId) : null;
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到目标 Bot。' };
        if (typeof toolName !== 'string' || !toolName.trim()) {
          return { ok: false, code: 'BRIDGE_TOOL_INVALID', message: '桥接工具名称无效。' };
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          return { ok: false, code: 'BRIDGE_ARGS_INVALID', message: '桥接参数格式无效。' };
        }
        if (Object.values(args).some(v => typeof v === 'function')) {
          return { ok: false, code: 'IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传入函数回调。' };
        }
        mainCtx.assertNoSecretLiterals(args, 'codex-dsh-bridge:invoke');
        const bridge = mainCtx.createBotCodexDshBridge(bot, { ipcUntrusted: true });
        const result = await bridge.invokeTool(toolName, args);
        if (toolName === 'delegate_to_dsh_bot') {
          const verification = mainCtx.verifyDelegationTaskReceipt(result);
          if (!verification.ok || !verification.verified) {
            return { ok: false, code: verification.code || 'TASK_RECEIPT_INVALID', message: '跨 Bot 委派回执校验失败。' };
          }
          return { ok: true, botId, toolName, result, receiptVerified: verification.ok === true && verification.verified === true };
        }
        return { ok: true, botId, toolName, result };
      } catch (error) {
        return { ok: false, code: error?.code || 'CODEX_DSH_BRIDGE_FAILED', message: mainCtx.redactSecrets(error?.message || '跨 Bot 桥接调用失败。') };
      }
    });
  handle('codex-workbench:view', async (_event, botId, options = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().getCodexWorkbenchView({
          bot,
          botId,
          instanceId: options?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_VIEW_FAILED',
          message: mainCtx.redactSecrets(error?.message || '加载 Codex 工作台失败。'),
        };
      }
    });
  handle('codex-workbench:preset-apply', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'CODEX_IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传递 callModel。' };
        }
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().applyCodexWorkbenchPreset({
          bot,
          botId,
          presetId: payload?.presetId,
          preset: payload?.preset,
          instanceId: payload?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_PRESET_APPLY_FAILED',
          message: mainCtx.redactSecrets(error?.message || '切换 Codex 工作台预设失败。'),
        };
      }
    });
  handle('codex-workbench:creator-generate', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'CODEX_IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传递 callModel。' };
        }
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().generateCodexWorkbenchFromCreator({
          bot,
          botId,
          id: payload?.id,
          domain: payload?.domain,
          title: payload?.title,
          prompt: payload?.prompt,
          blocks: payload?.blocks,
          customFields: payload?.customFields,
          instanceId: payload?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_CREATOR_FAILED',
          message: mainCtx.redactSecrets(error?.message || '一键生成 Codex 工作台失败。'),
        };
      }
    });
  handle('codex-workbench:dsh-convert', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'CODEX_IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传递 callModel。' };
        }
        mainCtx.assertNoSecretLiterals(payload, 'codex-workbench:dsh-convert');
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().convertAndApplyDshWorkbench({
          bot,
          botId,
          sampleId: payload?.sampleId,
          manifest: payload?.manifest,
          strategy: payload?.strategy,
          targetBotId: payload?.targetBotId,
          domain: payload?.domain,
          ipcUntrusted: true,
          instanceId: payload?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_DSH_CONVERT_FAILED',
          message: mainCtx.redactSecrets(error?.message || 'DSH 插件工作台转译失败。'),
        };
      }
    });
  handle('codex-workbench:market-install', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'CODEX_IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传递 callModel。' };
        }
        mainCtx.assertNoSecretLiterals(payload, 'codex-workbench:market-install');
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().installCodexWorkbenchPlugin({
          bot,
          botId,
          pluginId: payload?.pluginId,
          packageName: payload?.packageName,
          sampleId: payload?.sampleId,
          presetId: payload?.presetId,
          plugin: payload?.plugin,
          manifest: payload?.manifest,
          strategy: payload?.strategy,
          targetBotId: payload?.targetBotId,
          domain: payload?.domain,
          mount: payload?.mount !== false,
          ipcUntrusted: true,
          instanceId: payload?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_MARKET_INSTALL_FAILED',
          message: mainCtx.redactSecrets(error?.message || '安装 Codex 工作台插件失败。'),
        };
      }
    });
  handle('codex-workbench:market-uninstall', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        const view = await mainCtx.getCodexStudioController().uninstallCodexWorkbenchPlugin({
          bot,
          botId,
          pluginId: payload?.pluginId,
          instanceId: payload?.instanceId ?? null,
        });
        return { ok: true, ...view };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_MARKET_UNINSTALL_FAILED',
          message: mainCtx.redactSecrets(error?.message || '卸载 Codex 工作台插件失败。'),
        };
      }
    });
  handle('codex-workbench:page-artifact', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        return await mainCtx.getCodexStudioController().getCodexWorkbenchPageArtifact({
          bot,
          botId,
          presetId: payload?.presetId,
          format: payload?.format || 'html',
          instanceId: payload?.instanceId ?? null,
        });
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_PAGE_FAILED',
          message: mainCtx.redactSecrets(error?.message || '读取独立工作台 Page 失败。'),
        };
      }
    });
  handle('codex-workbench:action', async (_event, botId, payload = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId)) return { ok: false, code: 'BOT_ID_INVALID', message: '无效 Bot ID。' };
        if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'callModel') && payload.callModel !== undefined) {
          return { ok: false, code: 'CODEX_IPC_FUNCTION_FORBIDDEN', message: 'IPC 不允许传递 callModel。' };
        }
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '未找到目标 Bot。' };
        return await mainCtx.getCodexStudioController().executeCodexWorkbenchAction({
          bot,
          botId,
          workbenchRevision: payload?.workbenchRevision,
          panelId: payload?.panelId,
          actionId: payload?.actionId,
          arguments: payload?.arguments,
          actionNonce: payload?.actionNonce,
          approved: payload?.approved,
          confirmInHost: payload?.confirmInHost === true,
          ipcUntrusted: true,
          instanceId: payload?.instanceId ?? null,
        });
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'CODEX_WORKBENCH_ACTION_FAILED',
          message: mainCtx.redactSecrets(error?.message || 'Codex 工作台动作执行失败。'),
        };
      }
    });
  for (const [channel, method] of Object.entries({
      'temporary-bots:enter': 'enter', 'temporary-bots:leave': 'leave', 'temporary-bots:join': 'join'
    })) handle(channel, async (event, input) => {
      try { return await mainCtx.getTemporaryBotPages()[method](event.sender, input); }
      catch (error) { return { ok: false, code: error.code || 'TEMP_PAGE_FAILED', message: error.message }; }
    });
  handle('sidebar:suggest-bot-groups', (_event, input) => {
      if (!mainCtx.sidebarGroupSuggestions) mainCtx.sidebarGroupSuggestions = require('../sidebar-group-suggestions').createSidebarGroupSuggestions({
        getState: () => mainCtx.currentState,
        getOrganization: () => mainCtx.orgWorkspaceService?.organizationSnapshot(),
        getApi: bot => mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId)), assertOpen: mainCtx.assertExecutionOpen
      });
      return mainCtx.trackExecution(mainCtx.sidebarGroupSuggestions.suggest(input));
    });
  let applicationActions;
  handle('app-connections:action', (_event, request) => {
      if (!applicationActions) applicationActions = require('../credential-broker-desktop-actions').createCredentialDesktopActions({
        getHost: mainCtx.applicationCredentials, getTunnel: () => { mainCtx.applicationCredentials(); return mainCtx.credentialBrokerTunnel; },
        assertOpen: mainCtx.assertExecutionOpen,
        chooseFile: async () => {
          const selected = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('连接个人 harzva 授权服务', 'Connect personal harzva authorization service'),
            properties: ['openFile'], filters: [{ name: 'Bot Studio connection', extensions: ['json'] }] });
          return !selected.canceled && selected.filePaths.length === 1 ? selected.filePaths[0] : null;
        }, openExternal: url => mainCtx.shell.openExternal(url), changed: () => mainCtx.sendWorkbench('app-connections:changed', {}) });
      return applicationActions(request);
    });
  let platformActions;
  handle('platform-account:action', (event, request) => {
      if (!event.senderFrame || event.senderFrame !== mainCtx.win.webContents.mainFrame) return { ok: false, code: 'PLATFORM_DENIED' };
      if (!platformActions) platformActions = require('../platform-account-actions').createPlatformAccountActions({
        getClient: mainCtx.platformAccount, defaultDeviceName: () => mainCtx.deviceName().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80) || 'Bot Studio Mac', assertOpen: mainCtx.assertExecutionOpen, openExternal: url => mainCtx.shell.openExternal(url)
      });
      return platformActions(request);
    });
  handle('owner-services:action',async(_event,request)=>{try{return await mainCtx.personalOwnerServices().ownerAction(request);}catch(error){return{ok:false,code:error.code||'OWNER_SERVICES_UNAVAILABLE'};}});
  handle('mobile-web:status', () => mainCtx.getMobileWebManager().status());
  handle('native-voice:status', () => mainCtx.getMobileWebManager().nativeStatus());
  handle('native-voice:action', async (_event, request) => {
      try { return await require('../native-mobile-voice-actions').handleNativeVoiceAction(request, {
        getManager: mainCtx.getMobileWebManager, assertOpen: mainCtx.assertExecutionOpen,
        exportCertificate: async certificate => {
          const picked = await mainCtx.dialog.showSaveDialog(mainCtx.win, { title: '导出原生手机语音公开证书', defaultPath: 'Bot-Studio-Native-Voice-CA.cer', filters: [{ name: '公开 CA 证书', extensions: ['cer'] }] });
          if (picked.canceled || !picked.filePath) return { ok: true, canceled: true };
          mainCtx.assertExecutionOpen(); mainCtx.fs.writeFileSync(picked.filePath, certificate, { mode: 0o600 }); return { ok: true };
        }
      }); }
      catch (error) { return { ok: false, code: /^(?:NATIVE|VOICE|MOBILE|APP|META_PROFILE)_[A-Z_]+$/.test(error.code || '') ? error.code : 'NATIVE_ACTION_FAILED',
        message: '原生手机语音操作未完成，请检查连接状态后重试。' }; }
    });
  handle('mobile-web:action', async (_event, request) => {
      try { return await mainCtx.handleMobileWebAction(request); }
      catch (error) { return { ok: false, code: /^(?:MOBILE|APP|META_PROFILE)_[A-Z_]+$/.test(error.code || '') ? error.code : 'MOBILE_ACTION_FAILED',
        message: '手机连接操作未完成，请检查连接状态后重试。' }; }
    });
  handle('tencent-meeting:action', async (_event, request) => {
      try { return await mainCtx.handleTencentMeetingAction(request, { allowCopilotOpen: true }); }
      catch (error) {
        return { ok: false, code: error.code || 'TMEET_ACTION_FAILED', message: error.message || '腾讯会议操作失败，请检查配置后重试。' };
      }
    });
  handle('app-rpa:action', async (_event, request) => {
      const r = request && typeof request === 'object' ? request : {};
      const action = typeof r.action === 'string' ? r.action : 'bot-summary';
      const engine = mainCtx.getAppRpaEngine();
      try {
        if (action === 'list-apps') {
          const cleanEnv = mainCtx.sanitizeLocalAgentEnv(process.env);
          const [appsRes, detectedAgents] = await Promise.all([
            engine.listInstalledApps(),
            mainCtx.agents.detectAgents({ env: cleanEnv, pathEnv: cleanEnv.PATH || '', probeVersion: true }).catch(() => [])
          ]);
          return {
            ok: true,
            ...appsRes,
            localAgents: detectedAgents
              .filter(a => a && a.installed)
              .map(a => ({
                id: a.id,
                name: a.name,
                vendor: a.vendor,
                version: a.version || '',
                supportsCli: Boolean(a.transports?.cli),
                supportsAcp: Boolean(a.transports?.acp)
              }))
          };
        }
        if (action === 'bot-summary') {
          return { ok: true, ...engine.getBotSummary(String(r.botId || '')) };
        }
        if (action === 'bind') {
          mainCtx.assertExecutionOpen();
          return await engine.bindApp(String(r.botId || ''), {
            bundleId: String(r.bundleId || '').trim(),
            appName: String(r.appName || '').trim(),
            notes: String(r.notes || '').trim()
          });
        }
        if (action === 'unbind') {
          mainCtx.assertExecutionOpen();
          return engine.unbindApp(String(r.botId || ''), String(r.bundleId || '').trim());
        }
        if (action === 'inspect') {
          mainCtx.assertExecutionOpen();
          return await engine.inspectBoundApp(String(r.botId || ''), String(r.bundleId || '').trim(), {
            launchIfStopped: Boolean(r.launchIfStopped)
          });
        }
        if (action === 'delete-action') {
          mainCtx.assertExecutionOpen();
          return engine.deletePlaybookAction(String(r.botId || ''), String(r.bundleId || '').trim(), String(r.actionId || '').trim());
        }
        if (action === 'run-action') {
          mainCtx.assertExecutionOpen();
          return await engine.runAction(
            String(r.botId || ''),
            String(r.bundleId || '').trim(),
            String(r.actionId || r.actionName || '').trim(),
            r.params && typeof r.params === 'object' ? r.params : {}
          );
        }
        return { ok: false, code: 'APP_RPA_INVALID_ACTION', message: '未知的应用专精操作类型' };
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'APP_RPA_ACTION_FAILED',
          message: error.message || '应用专精操作失败'
        };
      }
    });
  handle('seeduplex-voice:action', async (_event, request) => {
      const r = request && typeof request === 'object' ? request : {};
      const action = typeof r.action === 'string' ? r.action : 'status';
      try {
        const host = mainCtx.getSeeduplexVoiceHost();
        if (action === 'capabilities') return await host.getCapabilities();
        if (action === 'status') return host.getStatus();
        if (action === 'start') {
          mainCtx.assertExecutionOpen();
          const { sessionId, botId, botName, scene, sceneTitle, upstreamMode, upstreamNotice } = await host.startSession({
            botId: r.botId || '',
            scene: r.scene || 'product_interview',
            sceneTitle: r.sceneTitle || '',
            customInstructions: r.instructions || '',
            customGreeting: r.greeting || ''
          });
          // The host's finish promise stays in the main process.
          return { ok: true, sessionId, botId, botName, scene, sceneTitle, upstreamMode, upstreamNotice };
        }
        if (action === 'event') return host.sendClientEvent(r.event);
        if (action === 'switch-bot') return host.switchBot({ botId: r.botId || '' });
        if (action === 'stop') return await host.closeSession({ waitForSummary: Boolean(r.waitForSummary) });
        return { ok: false, code: 'VOICE_ACTION_INVALID', message: '未知的语音操作' };
      } catch (error) {
        return { ok: false, code: error.code || 'VOICE_ACTION_FAILED', message: error.message || '实时语音操作失败' };
      }
    });
  handle('external-meeting:action', async (_event, request) => {
      const r = request && typeof request === 'object' ? request : {};
      const action = typeof r.action === 'string' ? r.action : 'status';
      try {
        const mgr = mainCtx.getExternalMeetingManager();
        if (action === 'status') return { ok: true, session: mgr.snapshot() };
        if (action === 'targets') return await mgr.listTargets();
        if (action === 'tm-setup') {
          mainCtx.assertExecutionOpen();
          return await mgr.setupTencentMeeting(r);
        }
        if (action === 'attach' || action === 'join-or-attach') {
          mainCtx.assertExecutionOpen();
          return await mgr.joinOrAttachTencentMeeting(r);
        }
        if (action === 'start') {
          mainCtx.assertExecutionOpen();
          return { ok: true, session: await mgr.start(r) };
        }
        if (action === 'switch-bot') {
          mainCtx.assertExecutionOpen();
          return mgr.switchBot(r.botId);
        }
        if (action === 'mode') {
          mainCtx.assertExecutionOpen();
          return { ok: true, session: await mgr.setMode(r.mode, r.outputDeviceUid) };
        }
        if (action === 'ask-cue') {
          mainCtx.assertExecutionOpen();
          return await mgr.askCue(r.prompt);
        }
        if (action === 'share-link') {
          mainCtx.assertExecutionOpen();
          return await mgr.shareLink(r);
        }
        if (action === 'playbook-demo') {
          mainCtx.assertExecutionOpen();
          return await mgr.startPlaybookDemo(r);
        }
        if (action === 'interrupt-qa') {
          mainCtx.assertExecutionOpen();
          return await mgr.interruptDemoWithQuestion(r.question, r);
        }
        if (action === 'stop-takeover') return mgr.stopTakeover();
        if (action === 'stop') return await mgr.stop({ writeRecap: r.writeRecap !== false });
        return { ok: false, code: 'MEETING_ACTION_INVALID', message: '未知的参会操作' };
      } catch (error) {
        return { ok: false, code: error.code || 'MEETING_ACTION_FAILED', message: error.message || '参会控制操作失败' };
      }
    });
  for (const operation of ['status', 'save', 'probe', 'advise', 'clear', 'classifierSave', 'classifierRemove']) {
      handle('jev:' + operation, async (_event, input) => {
        try { mainCtx.assertExecutionOpen(); return await mainCtx.jevAdvice()[operation](input); }
        catch (error) { return { ok: false, code: /^(?:JEV|CLASSIFIER)_[A-Z_]+$/.test(error.code || '') ? error.code : 'JEV_UNAVAILABLE' }; }
      });
    }
  handle('human-team:action', async (_event, request) => {
      try {
        if (!request || typeof request.action !== 'string' || Object.keys(request).some(key => !['action', 'input'].includes(key))) throw Object.assign(new Error('团队请求无效'), { code: 'HT_INVALID_INPUT' });
        if (request.action === 'retrySecureStorage') {
          if (request.input !== undefined && (!request.input || typeof request.input !== 'object' || Array.isArray(request.input) || Object.keys(request.input).length)) throw Object.assign(new Error('安全存储重试不接受参数'), { code: 'HT_INVALID_INPUT' });
          mainCtx.retryHumanTeamSecureStorage();
          const service = await mainCtx.getHumanTeamDesktop();
          mainCtx.assertExecutionOpen();
          return await service.handle('status', {});
        }
        if (['configure','signOut','signIn','signInPassword','changePassword','setEmployeeCredentials','confirmEmailBinding'].includes(request.action)) mainCtx.desktopPluginHost?.refreshBotbarCollaboration?.();
        const service = await mainCtx.getHumanTeamDesktop();
        mainCtx.assertExecutionOpen();
        if (request.action === 'networkConnect') {
          const descriptor = await service.deviceDescriptor(request.input?.deviceId);
          mainCtx.assertExecutionOpen();
          return await mainCtx.cloudConnect(descriptor);
        }
        const result = await service.handle(request.action, request.input || {});
        if (!['state','messages','collaboration','status','authCapabilities','ssoProviders','pollSSO','networkDirectory'].includes(request.action) || request.action === 'pollSSO' && result.signedIn || request.action === 'status' && !result.signedIn) mainCtx.desktopPluginHost?.refreshBotbarCollaboration?.();
        return result;
  
      } catch (error) { return { ok: false, code: error.code || 'HT_UNAVAILABLE', message: error.message || mainCtx.uiText('团队服务暂不可用', 'Team service is unavailable') }; }
    });
  handle('multi-codex-home:action', async (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!request || typeof request.action !== 'string' || Object.keys(request).some(key => !['action', 'input'].includes(key))) {
          throw Object.assign(new Error('Codex Home 请求无效。'), { code: 'CODEXHOME_INVALID_INPUT' });
        }
        if (request.action === 'chooseImport') {
          if (request.input && Object.keys(request.input).length) throw Object.assign(new Error('选择目录不接受参数。'), { code: 'CODEXHOME_INVALID_INPUT' });
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: '选择已有 Codex Home', properties: ['openDirectory', 'showHiddenFiles'] });
          mainCtx.assertExecutionOpen();
          return { ok: true, ...(picked.canceled ? { cancelled: true } : { path: picked.filePaths[0] }) };
        }
        const result = await mainCtx.multiCodexHomes().action(request.action, request.input || {});
        if (request.action === 'login' && ['chatgpt', 'chatgptDeviceCode'].includes(result.login?.type)) {
          // The account client already validates the official HTTPS auth URL.
          // Only the explicit login action may open it; polling never does.
          try { await mainCtx.shell.openExternal(result.login.authUrl || result.login.verificationUrl); }
          catch (_) {
            await mainCtx.multiCodexHomes().pool.cancelLogin(request.input?.homeId).catch(() => mainCtx.multiCodexHomes().pool.stop(request.input?.homeId));
            throw Object.assign(new Error('浏览器未能打开，已取消此次登录。请检查默认浏览器后重试，或使用设备码登录。'), { code: 'CODEX_LOGIN_BROWSER_FAILED' });
          }
        }
        return result;
      } catch (error) { return { ok: false, code: error.code || 'CODEXHOME_FAILED', message: error.message || 'Codex Home 操作未完成。' }; }
    });
  handle('codex-bot-home:action', async (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        if (['set-tuning', 'select-for-bot'].includes(request?.action) && request?.botId &&
            mainCtx.board?.list(request.botId).some(task => task.botId === request.botId && ['queued', 'running'].includes(task.status))) {
          throw Object.assign(new Error('该 Bot 当前仍有运行中或排队中的任务，请等待完成或取消后再修改设置。'), { code: 'EXECUTOR_BUSY' });
        }
        return await mainCtx.codexBotHomes().action(request || {});
      } catch (error) {
        return { ok: false, code: error.code || 'CODEX_BOT_HOME_FAILED', message: error.message || 'Codex Home 操作未完成。' };
      }
    });
  handle('native-agent-quota:read', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const executorId = typeof input?.executorId === 'string' ? input.executorId.trim() : '';
        if (!['agent:kimi', 'agent:agy', 'agent:codex'].includes(executorId)) {
          return { ok: false, code: 'UNSUPPORTED_EXECUTOR', message: '暂不支持查询此执行器的订阅额度。' };
        }
        const account = await mainCtx.nativeAgentQuota().readQuota(executorId, {
          model: typeof input?.model === 'string' ? input.model.trim() : '',
          scopeKey: typeof input?.scopeKey === 'string' && input.scopeKey.trim() ? input.scopeKey.trim() : 'default',
          force: input?.force === true,
          ...(executorId === 'agent:codex' && input?.codexTarget ? { codexTarget: input.codexTarget } : {})
        });
        return { ok: true, account };
      } catch (error) {
        return { ok: false, code: error.code || 'NATIVE_QUOTA_READ_FAILED', message: error.message || '读取原生订阅额度失败。' };
      }
    });
  handle('native-agent-quota:set-meta', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const executorId = typeof input?.executorId === 'string' ? input.executorId.trim() : '';
        const scopeKey = typeof input?.scopeKey === 'string' && input.scopeKey.trim() ? input.scopeKey.trim() : 'default';
        const meta = mainCtx.nativeAgentQuota().setSubscriptionMeta({
          executorId,
          scopeKey,
          ...(Object.prototype.hasOwnProperty.call(input || {}, 'expiresAt') ? { expiresAt: input.expiresAt } : {}),
          ...(Object.prototype.hasOwnProperty.call(input || {}, 'subscriptionTag') ? { subscriptionTag: input.subscriptionTag } : {})
        });
        const account = await mainCtx.nativeAgentQuota().readQuota(executorId, {
          model: typeof input?.model === 'string' ? input.model.trim() : '',
          scopeKey,
          force: false
        });
        return { ok: true, meta, account };
      } catch (error) {
        return { ok: false, code: error.code || 'SUBSCRIPTION_META_FAILED', message: error.message || '保存订阅信息失败。' };
      }
    });
  handle('agent:launch-login', async (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        const { AGENT_LOGIN_HINTS } = require('../agent-error-remediation');
        const rawId = typeof request?.agentId === 'string' ? request.agentId.trim().toLowerCase() : '';
        if (!rawId || !Object.prototype.hasOwnProperty.call(AGENT_LOGIN_HINTS, rawId)) {
          return { ok: false, code: 'INVALID_AGENT_ID', message: mainCtx.uiText('不支持的智能体标识。', 'Unsupported agent identifier.') };
        }
        if (rawId === 'codex') {
          const res = await mainCtx.codexBotHomes().action({
            action: 'login',
            type: 'chatgpt',
            mode: request?.codexHomeId ? 'bound' : 'default',
            ...(request?.codexHomeId ? { homeId: String(request.codexHomeId) } : {}),
            ...(request?.codexHomePath ? { path: String(request.codexHomePath) } : {})
          });
          return { mode: 'oauth', ...res };
        }
        const hint = AGENT_LOGIN_HINTS[rawId];
        const command = String(hint?.loginCommand || '').trim();
        if (!command) {
          return { ok: false, mode: 'manual', code: 'LOGIN_COMMAND_UNAVAILABLE', message: hint?.authHintZh || mainCtx.uiText('请手动检查该执行器登录配置。', 'Please sign in manually for this agent.') };
        }
        if (process.platform === 'darwin') {
          const { execFile } = require('node:child_process');
          const desktopEnv = mainCtx.desktopEnvironment(process.env);
          const safePath = String(desktopEnv.PATH || '/usr/local/bin:/usr/bin:/bin').replace(/["\\$`]/g, '');
          const shellLine = `export PATH="${safePath}"; ${command}`;
          const osaLine = shellLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          await new Promise((resolve, reject) => {
            execFile('/usr/bin/osascript', [
              '-e', 'tell application "Terminal" to activate',
              '-e', `tell application "Terminal" to do script "${osaLine}"`
            ], { timeout: 8000 }, err => err ? reject(err) : resolve());
          });
          return { ok: true, mode: 'terminal', agentId: rawId, command, label: hint.label };
        }
        return { ok: false, mode: 'manual', agentId: rawId, command, message: mainCtx.uiText('请在终端运行：', 'Run in Terminal: ') + command };
      } catch (error) {
        return { ok: false, code: error?.code || 'AGENT_LOGIN_FAILED', message: error?.message || mainCtx.uiText('启动重新登录失败。', 'Failed to launch sign-in.') };
      }
    });
  const claudeRequest = operation => async (_event, input) => {
    try {
      const {settingDefinition, validateSettingArgs} = require('../agent-settings-catalog');
      const write = operation === 'select';
      validateSettingArgs(settingDefinition(write ? 'claude.route-select' : 'claude.route-status'), input);
      const service = mainCtx.agentRuntime?.claudeRepair;
      if (!service) return { ok: false, code: 'CLAUDE_NOT_READY' };
      if (operation === 'current') return service.currentRoute(input.botId);
      if (!write) return await service.status(input.botId);
      const receipt = await service.select(input);
      if (receipt.changed) {
        try { mainCtx.win?.webContents.send('claude-route:changed', {botId:receipt.botId, revision:receipt.revision}); } catch {}
      }
      return receipt;
    } catch (error) {
      return { ok: false, code: /^(?:CLAUDE_|SETTINGS_)[A-Z_]+$/.test(error?.code || '') ? error.code : 'CLAUDE_ROUTE_UNAVAILABLE' };
    }
  };
  handle('claude-route:current', claudeRequest('current'));
  handle('claude-route:status', claudeRequest('status'));
  handle('claude-route:select', claudeRequest('select'));
  handle('smart-route:action', async (_event, request) => {
      try {
        return await mainCtx.handleSmartRouteAction(request || {});
      } catch (error) {
        return { ok: false, code: error.code || 'SMART_ROUTE_FAILED', message: error.message || '智能路由操作未完成。' };
      }
    });
  handle('bot-permission-policy:action', async (_event, request) => {
      try {
        return await mainCtx.handleBotPermissionPolicyAction(request || {});
      } catch (error) {
        return { ok: false, code: error.code || 'PERMISSION_POLICY_FAILED', message: error.message || '权限策略操作未完成。' };
      }
    });
  handle('magpie:install', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!input || Object.keys(input).some(key => key !== 'kind') || !['file', 'directory', 'bundled'].includes(input.kind)) return { ok: false, code: 'MAGPIE_INVALID', message: mainCtx.uiText('请选择插件安装方式。', 'Choose a plugin installation method.') };
        let sourcePath;
        if (input.kind === 'bundled') sourcePath = mainCtx.path.join(APP_ROOT, 'vendor/dsh-x-magpie-0.7.2.tgz');
        else {
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('导入 DSH 插件', 'Import DSH plugin'),
            properties: [input.kind === 'directory' ? 'openDirectory' : 'openFile'],
            ...(input.kind === 'file' ? { filters: [{ name: 'DSH plugin', extensions: ['tgz'] }] } : {}) });
          if (picked.canceled || !picked.filePaths[0]) {
            mainCtx.assertExecutionOpen();
            return { ...await mainCtx.magpieConnections().invoke('status'), cancelled: true };
          }
          sourcePath = picked.filePaths[0];
        }
        mainCtx.assertExecutionOpen();
        const result = input.kind === 'bundled' ? await mainCtx.magpieConnections().invoke('install') : await mainCtx.magpieConnections().importSelectedBundle(sourcePath);
        if (result.ok) mainCtx.sendWorkbench('magpie:changed', result);
        return result;
      } catch (error) {
        return {
          ok: false,
          code: /^MAGPIE_[A-Z_]+$/.test(error?.code || '') ? error.code : 'MAGPIE_INSTALL',
          message: mainCtx.uiText('插件导入未成功，请检查发布包及依赖声明。', 'Plugin import failed. Check the release package and dependency declarations.'),
        };
      }
    });
  for (const operation of ['status', 'configure', 'enable', 'disable', 'sync', 'useModel']) {
      handle('magpie:' + operation, async (_event, input) => {
        try { mainCtx.assertExecutionOpen(); const result = await mainCtx.magpieConnections().invoke(operation, input); if (result.ok) mainCtx.sendWorkbench('magpie:changed', result); return result; }
        catch (error) { return { ok: false, code: /^MAGPIE_[A-Z_]+$/.test(error.code || '') ? error.code : 'MAGPIE_FAILED',
          message: mainCtx.uiText('插件操作未成功，请检查依赖状态、网关地址和密钥。', 'Plugin operation failed. Check dependencies, gateway address and key.') }; }
      });
    }
  handle('magpie:hub-summary', async () => {
      try {
        mainCtx.assertExecutionOpen();
        const summary = await mainCtx.harnessMagpieBridge().getMagpieHubSummary();
        return {
          ok: summary?.ok !== false,
          magpieInstalled: Boolean(summary?.magpieInstalled),
          providersCount: Number(summary?.providersCount || 0),
          providerIds: Array.isArray(summary?.providerIds) ? summary.providerIds : [],
          accountsCount: Number(summary?.accountsCount || 0),
          gatewayUrl: String(summary?.gatewayUrl || ''),
          gatewayReachable: Boolean(summary?.gatewayReachable),
          modelsCount: Number(summary?.modelsCount || 0)
        };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'MAGPIE_HUB_SUMMARY_FAILED',
          message: mainCtx.uiText('读取 Magpie 路由器状态失败。', 'Failed to read Magpie router hub status.')
        };
      }
    });
  handle('magpie:provider-upsert', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const result = await mainCtx.harnessMagpieBridge().upsertProviderAndSync(input || {});
        if (result?.ok) mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
        return result;
      } catch (error) {
        if (['ABORTED', 'SETTINGS_SCOPE_DENIED', 'SETTINGS_HOST_INVALID', 'SETTINGS_INVALID'].includes(error?.code)) throw error;
        const { scrubSecrets } = require('../harness-magpie-bridge');
        return {
          ok: false,
          code: error?.code || 'MAGPIE_PROVIDER_UPSERT_FAILED',
          message: scrubSecrets(error?.message || mainCtx.uiText('添加或同步模型供应商失败。', 'Failed to upsert and sync model provider.'), [input?.apiKey])
        };
      }
    });
  handle('magpie:providers-sync', async () => {
      try {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const res = await mainCtx.harnessMagpieBridge().syncStudioToMagpie();
        if (res?.ok || res?.committed) mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
        return {
          ok: res?.ok !== false,
          ...(res?.committed ? { committed: true } : {}),
          ...(res?.accessRevoked ? { accessRevoked: true } : {}),
          ...(res?.readbackRequired ? { readbackRequired: true } : {}),
          ...(res?.code ? { code: res.code } : {}),
          ...(res?.message ? { message: res.message } : {}),
          magpieInstalled: Boolean(res?.magpieInstalled),
          addedCount: Number(res?.addedCount || 0),
          updatedCount: Number(res?.updatedCount || 0),
          unchangedCount: Number(res?.unchangedCount || 0),
          skippedLoopbackCount: Number(res?.skippedLoopbackCount || 0),
          errorCount: Number(res?.errorCount || 0),
          providerResults: Array.isArray(res?.providerResults) ? res.providerResults : [],
          importedCodexCount: Number(res?.importedCodexCount || 0),
          providersCount: Number(res?.providersCount || 0),
          accountsCount: Number(res?.accountsCount || 0),
          gatewayUrl: String(res?.gatewayUrl || ''),
          gatewayReachable: Boolean(res?.gatewayReachable),
          modelsCount: Number(res?.modelsCount || 0)
        };
      } catch (error) {
        if (['ABORTED', 'SETTINGS_SCOPE_DENIED', 'SETTINGS_HOST_INVALID'].includes(error?.code)) throw error;
        const { scrubSecrets } = require('../harness-magpie-bridge');
        return {
          ok: false,
          code: error?.code || 'MAGPIE_PROVIDERS_SYNC_FAILED',
          message: scrubSecrets(error?.message || mainCtx.uiText('同步模型供应商到 Magpie 路由器失败。', 'Failed to sync providers to Magpie router.'))
        };
      }
    });
  handle('cli-bridge:settings-directory', (_event, input) => {
      const bridgeFile = mainCtx.app.isPackaged
        ? mainCtx.path.join(process.resourcesPath, 'app.asar.unpacked', 'bin', 'openbot-mcp')
        : mainCtx.path.join(APP_ROOT, 'bin', 'openbot-mcp');
      const mcpCommand = process.platform === 'darwin' && mainCtx.fs.existsSync(bridgeFile) ? bridgeFile : null;
      if (!mainCtx.cliBridge?.server?.listening) return { running: false, bots: [], mcpCommand };
      const bots = mainCtx.cliBridge.bots()
        .filter(bot => input?.all === true || bot.id === input?.botId)
        .map(({ id, name, textAvailable, workspaceAvailable }) => ({ id, name, textAvailable, workspaceAvailable }));
      return { running: true, bots, mcpCommand };
    });
  handle('cli-bridge:get-ui-preferences', () => {
      try {
        return mainCtx.cliBridgeHost().getUiPreferences({ kind: 'owner' });
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'UI_PREFS_READ_FAILED',
          message: error.message || '读取展示皮肤失败。',
          mcpUiSkin: 'studio',
          availableSkins: ['studio', 'kimi', 'rail', 'terminal'],
        };
      }
    });
  handle('cli-bridge:set-ui-preferences', (_event, input) => {
      try {
        return mainCtx.cliBridgeHost().setUiPreferences(input, { kind: 'owner' });
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'UI_PREFS_WRITE_FAILED',
          message: error.message || '保存展示皮肤失败。',
        };
      }
    });
  for (const operation of ['status', 'configure', 'publish', 'setAgentPolicy', 'grant', 'revoke', 'remove', 'start', 'stop', 'setAutoStart', 'setWebPolicy']) {
      handle('bot-service:' + operation, async (_event, input) => {
        try { mainCtx.assertExecutionOpen(); return await mainCtx.botServices()[operation](input); }
        catch (error) { return { ok: false, code: error.code || 'BOT_SERVICE_FAILED',
          message: /^[A-Z0-9_]+$/.test(error.code || '') ? error.message : mainCtx.uiText('BOT 服务操作未成功，请检查配置后重试。', 'Bot service operation failed. Check settings and retry.') }; }
      });
    }
  handle('bot-service:createConstrainedCodexBot', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
          throw Object.assign(new Error('创建参数格式无效。'), { code: 'INVALID_ARGUMENT' });
        }
        const allowed = ['name', 'persona', 'model', 'agentPolicy'];
        if (Object.keys(input).some(key => !allowed.includes(key))) {
          throw Object.assign(new Error('包含不支持的创建字段。'), { code: 'INVALID_ARGUMENT' });
        }
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name || name.length > 40) {
          throw Object.assign(new Error('请输入 1–40 个字符的共享 Bot 名称。'), { code: 'INVALID_ARGUMENT' });
        }
        if (input.persona !== undefined && (typeof input.persona !== 'string' || input.persona.length > 8000)) {
          throw Object.assign(new Error('角色设定过长或格式无效（最多 8000 字符）。'), { code: 'INVALID_ARGUMENT' });
        }
        if (input.model !== undefined && (typeof input.model !== 'string' || input.model.trim().length > 120)) {
          throw Object.assign(new Error('模型名称格式无效。'), { code: 'INVALID_ARGUMENT' });
        }
        const persona = typeof input.persona === 'string' ? input.persona.trim() : '';
        const model = typeof input.model === 'string' ? input.model.trim() : '';
        const { normalizeAgentPolicy, resolveSandboxBackend } = require('../constrained-codex-runner');
        const policy = normalizeAgentPolicy(input.agentPolicy);
        const serviceManager = mainCtx.botServices();
        serviceManager.resolveBillingProfile(policy.billingProfileId);
        const backend = resolveSandboxBackend(policy.sandboxBackend, {
          backends: serviceManager.constrainedRunner.detectBackends(),
        });
        if (backend.id === 'seatbelt') {
          serviceManager.constrainedRunner.resolveCodexCommand(null, 'seatbelt');
        }
        const created = await mainCtx.trackExecution(mainCtx.botCreation.create({
          name,
          executorId: 'agent:codex',
          ...(model ? { model } : {}),
          ...(persona ? { persona } : {}),
        }));
        if (!created?.ok || !created.botId) {
          throw Object.assign(new Error('未能创建 Codex BOT。'), { code: 'BOT_CREATION_FAILED' });
        }
        try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
        const status = await serviceManager.publish({ botId: created.botId, agentPolicy: policy });
        return { ok: true, botId: created.botId, status };
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'BOT_SERVICE_FAILED',
          message: /^[A-Z0-9_]+$/.test(error.code || '')
            ? error.message
            : mainCtx.uiText('创建约束共享 Codex BOT 未成功，请检查计费配置与沙箱后重试。', 'Could not create constrained shared Codex BOT. Check billing profile and sandbox settings.'),
        };
      }
    });
  for (const operation of ['status', 'save', 'probe', 'connect', 'disconnect', 'remove', 'view']) {
      handle('feishu:' + operation, async (_event, input) => {
        try { mainCtx.assertExecutionOpen(); return await mainCtx.feishuConnections()[operation](input); }
        catch (error) { return { ok: false, code: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'FEISHU_FAILED',
          message: mainCtx.uiText('飞书连接操作未成功，请检查配置后重试。', 'Feishu connection operation failed. Check settings and retry.') }; }
      });
    }
  handle('appearance:get', () => mainCtx.appearance.view());
  handle('superbot:status', () => {
      try {
        const file = mainCtx.path.join(mainCtx.app.getPath('userData'), 'superbot-mode.json');
        const value = mainCtx.fs.existsSync(file) ? mainCtx.validateSuperbotConfig(JSON.parse(mainCtx.fs.readFileSync(file, 'utf8'))) : { enabled: false };
        return { ok: true, enabled: value.enabled === true };
      } catch (_) { return { ok: true, enabled: false }; }
    });
  handle('superbot:set-enabled', (_e, value) => {
      const config = mainCtx.validateSuperbotConfig({ enabled: value === true });
      const file = mainCtx.path.join(mainCtx.app.getPath('userData'), 'superbot-mode.json');
      mainCtx.fs.mkdirSync(mainCtx.app.getPath('userData'), { recursive: true });
      mainCtx.writeJson(file, { enabled: config.enabled, updatedAt: new Date().toISOString() });
      mainCtx.superbotModeConfig.cache = null;
      return { ok: true, enabled: config.enabled };
    });
  handle('benchmark:action', (_e, req) => mainCtx.benchmarkAction(req));
  handle('appearance:set-chat-typography', (_event, value) => {
      const result = mainCtx.appearance.setChatTypography(value);
      if (result.ok) mainCtx.sendWorkbench('appearance:changed', mainCtx.appearance.view());
      return result;
    });
  handle('appearance:set-sidebar-avatar-size', (_event, size) => {
      const result = mainCtx.appearance.setSidebarAvatarSize(size);
      if (result.ok) mainCtx.sendWorkbench('appearance:changed', mainCtx.appearance.view());
      return result;
    });
  handle('appearance:set', (_event, theme) => mainCtx.appearance.set(theme));
  handle('appearance:set-language', (_event, language) => {
      const result = mainCtx.appearance.setLanguage(language);
      if (result.ok) mainCtx.sendWorkbench('appearance:changed', mainCtx.appearance.view());
      return result;
    });
  for (const [channel, method, failCode, fallbackZh, fallbackEn] of [
      ['weixin-clawbot:status', 'status', 'WEIXIN_STATUS_FAILED', '微信 ClawBot 状态读取失败。', 'Could not read WeChat ClawBot status.'],
      ['weixin-clawbot:save-settings', 'saveSettings', 'WEIXIN_SETTINGS_FAILED', '微信 ClawBot 设置保存失败。', 'Could not save WeChat ClawBot settings.'],
      ['weixin-clawbot:import-agy', 'importFromClawbotAgy', 'WEIXIN_IMPORT_FAILED', '导入本机 clawbot-agy 登录失败。', 'Could not import local clawbot-agy credentials.'],
      ['weixin-clawbot:start-login', 'startLogin', 'WEIXIN_LOGIN_FAILED', '微信 ClawBot 扫码启动失败。', 'Could not start WeChat ClawBot QR sign-in.'],
      ['weixin-clawbot:cancel-login', 'cancelLogin', 'WEIXIN_LOGIN_FAILED', '取消微信扫码失败。', 'Could not cancel WeChat ClawBot QR sign-in.'],
      ['weixin-clawbot:connect', 'connect', 'WEIXIN_CONNECTION_FAILED', '微信 ClawBot 连接失败。', 'Could not connect WeChat ClawBot.'],
      ['weixin-clawbot:disconnect', 'disconnect', 'WEIXIN_CONNECTION_FAILED', '断开微信 ClawBot 失败。', 'Could not disconnect WeChat ClawBot.'],
      ['weixin-clawbot:logout', 'logout', 'WEIXIN_LOGOUT_FAILED', '解绑微信 ClawBot 失败。', 'Could not sign out of WeChat ClawBot.'],
    ]) {
      handle(channel, async (_event, input) => {
        try {
          mainCtx.assertExecutionOpen();
          return await mainCtx.weixinClawbot()[method](input);
        } catch (error) {
          return {
            ok: false,
            code: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : failCode,
            message: mainCtx.uiText(fallbackZh, fallbackEn),
          };
        }
      });
    }
  handle('weixin-clawbot:test-notify', async (_event, input = {}) => {
      try {
        mainCtx.assertExecutionOpen();
        const text = typeof input?.text === 'string' && input.text.trim()
          ? input.text.trim()
          : 'Bot Studio 微信 ClawBot 测试通知：如果收到此消息，说明遇阻找人通道已畅通。';
        const requestId = 'wx_test_' + mainCtx.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        return await mainCtx.weixinClawbot().sendNotification({
          requestId,
          ...(typeof input?.recipientUserId === 'string' && input.recipientUserId.trim() ? { recipientUserId: input.recipientUserId.trim() } : {}),
          text,
        });
      } catch (error) {
        return {
          ok: false,
          code: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'WEIXIN_TEST_FAILED',
          message: mainCtx.uiText('发送微信测试通知失败。', 'Could not send WeChat ClawBot test alert.'),
        };
      }
    });
  for (const [channel, method, failCode, fallbackZh, fallbackEn] of [
      ['escalation:status', 'status', 'ESCALATION_STATUS_FAILED', '遇阻通知配置读取失败。', 'Could not load human escalation status.'],
      ['escalation:save-policy', 'savePolicy', 'ESCALATION_SAVE_FAILED', '遇阻通知策略保存失败。', 'Could not save human escalation policy.'],
      ['escalation:save-webhook', 'saveFeishuWebhook', 'ESCALATION_WEBHOOK_FAILED', '飞书 Webhook 保存失败。', 'Could not save Feishu webhook.'],
      ['escalation:remove-webhook', 'removeFeishuWebhook', 'ESCALATION_WEBHOOK_FAILED', '飞书 Webhook 删除失败。', 'Could not remove Feishu webhook.'],
      ['escalation:test-webhook', 'testFeishuWebhook', 'ESCALATION_TEST_FAILED', '飞书 Webhook 测试发送失败。', 'Could not test Feishu webhook.'],
      ['escalation:test-feishu-app', 'testFeishuApp', 'ESCALATION_TEST_FAILED', '飞书应用测试通知发送失败。', 'Could not test Feishu app notification.'],
      ['escalation:test-all', 'testAllChannels', 'ESCALATION_TEST_FAILED', '全通道通知测试失败。', 'Could not test escalation channels.'],
    ]) {
      handle(channel, async (_event, input) => {
        try {
          mainCtx.assertExecutionOpen();
          return await mainCtx.humanEscalation()[method](input);
        } catch (error) {
          return {
            ok: false,
            code: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : failCode,
            message: mainCtx.uiText(fallbackZh, fallbackEn),
          };
        }
      });
    }
  const formatProposalError = (error, fallbackCode, fallbackMsg) => {
      const code = /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : fallbackCode;
      const rawSolutions = Array.isArray(error?.remediationOptions) ? error.remediationOptions : [];
      const solutions = rawSolutions.length >= 2 ? rawSolutions : [
        ...rawSolutions,
        { id: 'refresh_proposals', title: '刷新提案列表后重试', detail: '核对最新修订号及关联工作树状态后再尝试。' },
        { id: 'switch_executor', title: '更换可用执行 Bot 或人工处理', detail: '可改派其他已登录 Codex / DSH Bot，或在项目目录手工确认处理。' },
      ];
      return {
        ok: false,
        code,
        message: String(error?.message || fallbackMsg || code),
        solutions,
        ...(error?.proposal ? { proposal: error.proposal } : {}),
      };
    };
  handle('feedback-proposals:list', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.feedbackProposalsHost().list(input && typeof input === 'object' ? input : {});
      } catch (error) {
        return formatProposalError(error, 'PROPOSALS_LIST_FAILED', '读取外部待采纳提案失败。');
      }
    });
  handle('feedback-proposals:get', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.feedbackProposalsHost().get(input?.id);
      } catch (error) {
        return formatProposalError(error, 'PROPOSAL_GET_FAILED', '读取外部提案详情失败。');
      }
    });
  handle('feedback-proposals:dispatch-l1', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.feedbackProposalsHost().dispatchL1(input && typeof input === 'object' ? input : {});
      } catch (error) {
        return formatProposalError(error, 'PROPOSAL_DISPATCH_FAILED', '派发外部提案到 L1 隔离工作树失败。');
      }
    });
  handle('feedback-proposals:accept', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.feedbackProposalsHost().accept(input && typeof input === 'object' ? input : {});
      } catch (error) {
        return formatProposalError(error, 'PROPOSAL_ACCEPT_FAILED', '人工采纳外部提案失败。');
      }
    });
  handle('feedback-proposals:reject', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.feedbackProposalsHost().reject(input && typeof input === 'object' ? input : {});
      } catch (error) {
        return formatProposalError(error, 'PROPOSAL_REJECT_FAILED', '驳回外部提案失败。');
      }
    });
  handle('app:info', () => ({
      version: mainCtx.app.getVersion(),
      appVersion: mainCtx.app.getVersion(),
      runtime: mainCtx.desktopRuntimeInfo ? structuredClone(mainCtx.desktopRuntimeInfo) : null,
      ...mainCtx.primaryIdentity(mainCtx.currentState),
      userData: mainCtx.app.getPath('userData'),
      platform: process.platform,
      packaged: mainCtx.app.isPackaged,
      agentDriver: mainCtx.agentDriver.describeAgentDriver(),
      executionHost: mainCtx.executionHost.describe(),
      recoveryWarning: [mainCtx.dataDirectory.warning, mainCtx.store.lastError, mainCtx.config.lastError, mainCtx.appearance.warning, mainCtx.secrets.lastError, mainCtx.hub.lastError, mainCtx.runtimeHealth.warning,
        mainCtx.actionLedger.warning, mainCtx.executionHost.warning, mainCtx.quietNotifications && mainCtx.quietNotifications.warning, mainCtx.desktopSteeringWarning].filter(Boolean).join('\n')
    }));
  handle('state:load', event => {
      if (mainCtx.profileWriteBlocked) {
        mainCtx.markServedBotRevs(event?.sender?.id, mainCtx.currentState?.bots);
        return mainCtx.currentState;
      }
      let st;
      try { st = mainCtx.store.load(); }
      catch (error) {
        if (error.code !== 'MEMORY_RECOVERY_REQUIRED') throw error;
        mainCtx.profileWriteBlocked = true;
        mainCtx.markServedBotRevs(event?.sender?.id, mainCtx.currentState?.bots);
        return mainCtx.currentState;
      }
      if (mainCtx.store.lastError) {
        mainCtx.profileWriteBlocked = true;
        mainCtx.markServedBotRevs(event?.sender?.id, mainCtx.currentState?.bots);
        return mainCtx.currentState;
      }
      if (st) {
        const normalized = mainCtx.normalizePrimary(st);
        const ensured = mainCtx.withStudioPresenter(normalized);
        st = ensured.state;
        mainCtx.replaceCurrentState(st);
        if (ensured.changed && !mainCtx.profileWriteBlocked) {
          try { mainCtx.store.save(st); } catch (_) {}
        }
      }
      const result = mainCtx.isEmptyStudioVault()
        ? { ...(st || mainCtx.currentState), studioVaultInitialization: 'empty', ...(!st ? { mayRecoverLegacyState: true } : {}) }
        : st;
      mainCtx.markServedBotRevs(event?.sender?.id, result?.bots);
      return result;
    });
  return {};
}

module.exports = { registerDshAndMiscIpc };
