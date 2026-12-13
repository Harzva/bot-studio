'use strict';

const path = require('node:path');

function createProfileVaultOpsDomain(mainCtx) {
  const APP_ROOT = mainCtx.__dirname || path.resolve(__dirname, '..', '..');
  function deviceName() {
    const saved = mainCtx.config.nodeView().device;
    return saved || (mainCtx.os.hostname() || 'device').replace(/\.local$/i, '').slice(0, 40);
  }

  function vaultDir() {
    return mainCtx.config.nodeView().vaultDir || mainCtx.path.join(mainCtx.app.getPath('userData'), 'vault');
  }

  function getVault() {
    const dir = mainCtx.path.resolve(vaultDir());
    if (!mainCtx.vaultCache || mainCtx.vaultCache.dir !== dir) mainCtx.vaultCache = mainCtx.settingsCommitContext.protect(new mainCtx.Vault({ dir, device: deviceName() }), ['write', 'remove']);
    return mainCtx.vaultCache;
  }

  function nodeRoutes() {
    if (!mainCtx.nodeRouteManager) mainCtx.nodeRouteManager = new (require('../node-route-manager').NodeRouteManager)({
      dir:mainCtx.path.join(mainCtx.app.getPath('userData'),'node-routes'),assertOpen:mainCtx.assertExecutionOpen,
      getConfig:()=>({preferLan:mainCtx.config.view().preferLan,nodeConfig:(...args)=>mainCtx.config.nodeConfig(...args)}),
      confirm:binding=>mainCtx.ownerApproval({type:'question',title:mainCtx.uiText('登记节点连接身份','Enroll node connection identity'),
        message:mainCtx.uiText('确认通过可信管理渠道核对了这些节点身份？','Have you verified these node identities through a trusted management channel?'),
        detail:JSON.stringify({nodeConfigId:binding.nodeConfigId,nodeId:binding.nodeId,machine:binding.machine,hostKeyAlias:binding.hostKeyAlias,routes:binding.routes,tls:{serverName:binding.tls.serverName,pins:binding.tls.pins}},null,2),
        buttons:[mainCtx.uiText('取消','Cancel'),mainCtx.uiText('核对并登记','Verify and enroll')],defaultId:0,cancelId:0})
    });
    return mainCtx.nodeRouteManager;
  }

  function nodeClient(override, nodeId) {
    const selected = mainCtx.config.nodeConfig(override, nodeId);
    const accountDevice = require('../device-network-node').accountDeviceNodeClient(selected, mainCtx.getHumanTeamDesktop);
    if (accountDevice) return accountDevice;
    const enrolled=nodeRoutes().client(selected);if(enrolled)return enrolled;
    if (mainCtx.cloudOnboarding) mainCtx.cloudOnboarding.guard(selected.url, selected.id);
    return new mainCtx.NodeClient({ ...selected, timeout: 6000 });
  }

  function cloudChoices() {
    return mainCtx.currentState.bots.map(bot => {
      try {
        const api = mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId));
        return { id:bot.id, name:bot.name, model:api.model, harness:mainCtx.agentDriver.describeAgentDriver(bot.harness).id,
          available:!bot.agent?.id && bot.toolsEnabled===true && !!api.apiKey && !!api.model };
      } catch (_) { return { id:bot.id, name:bot.name, available:false }; }
    });
  }

  function cloudMaterial(ids) {
    const profiles=[], bots=[];
    for (const id of ids) {
      const bot=mainCtx.currentState.bots.find(b=>b.id===id);
      if (!bot || bot.agent?.id || bot.toolsEnabled!==true) throw new Error('先为所选执行 Bot 配置模型并开启工具');
      if (mainCtx.board.list().some(t=>t.botId===id && ['queued','running'].includes(t.status))) throw new Error('所选 Bot 仍有任务，请先停止或等待');
      const api=mainCtx.botApiSettings(bot,mainCtx.config.effective(bot.providerId));
      if (!api.apiKey || !api.model) throw new Error('所选 Bot 缺少模型或 API 凭据');
      const providerId='cloud_'+mainCtx.crypto.createHash('sha256').update(id).digest('hex').slice(0,20);
      profiles.push({id:providerId,name:bot.name,baseUrl:api.baseUrl,apiKey:api.apiKey,model:api.model});
      bots.push({id:bot.id,name:bot.name,avatar:bot.avatar,color:bot.color,persona:bot.persona || '',model:api.model,providerId,
        harness:mainCtx.agentDriver.describeAgentDriver(bot.harness).id,temperature:api.temperature,toolsEnabled:true,executionLocation:'local',agent:null,
        messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}});
    }
    return {bots:{version:3,bots,activeId:bots[0].id,primaryBotId:bots[0].id,orgMinimal:false,shared:{files:[],skills:[]}},
      config:{profiles,activeProfileId:profiles[0].id}};
  }

  async function cloudConnect(result) {
    for (const remote of result.bots) { const existing = mainCtx.botById(remote.id); if (existing) mainCtx.cloudHostBindings.assertCloudExecutor(existing); }
    const existingIds = result.bots.filter(remote => mainCtx.botById(remote.id)).map(remote => remote.id);
    const reusedIds = new Set(existingIds.filter(id => mainCtx.botById(id).executionLocation === 'node' && mainCtx.remoteExecution.resolvedBotHost(id) === result.hostId));
    const changingIds = existingIds.filter(id => !reusedIds.has(id));
    const bindingStamp = () => JSON.stringify(existingIds.map(id => { const b=mainCtx.botById(id);return [id,b?.executionLocation,b?.nodeHostId||'',b?.settingsRevision||0]; }));
    const expectedBindings = bindingStamp();
    const existing=mainCtx.config.nodeConfigs().find(n=>n.hostId===result.hostId || !n.hostId&&n.url===result.url);
    const sameConnection = existing && existing.url === result.url && existing.token === result.token;
    const check = await mainCtx.cloudHostBindings.prepareHostChange({ state: () => mainCtx.currentState, config: mainCtx.config, remote: mainCtx.remoteExecution, tasks: () => mainCtx.board.list(), localScreen: id => mainCtx.screens.status(id), botIds: changingIds, isBusy: cloudBotBusy });
    check();
    for (const remote of result.bots) {
      const local=mainCtx.currentState.bots.find(b=>b.id===remote.id);
      if (local?.nodeHostId && local.nodeHostId!==result.hostId) return {ok:false,code:'REMOTE_TARGET_MISMATCH',message:'同 ID Bot 已绑定另一节点，未覆盖身份'};
      if (!reusedIds.has(remote.id) && mainCtx.board.list().some(t=>t.botId===remote.id && mainCtx.cloudHostBindings.pending(t))) return {ok:false,code:'CLOUD_BOT_BUSY',message:'所选 Bot 仍有任务，请先停止或等待'};
    }
    if (!sameConnection && mainCtx.board.list().some(t=>t.executorKind==='remote' && t.remoteExecution?.hostId===result.hostId && mainCtx.cloudHostBindings.pending(t))) return {ok:false,code:'CLOUD_BOT_BUSY',message:'目标主机仍有任务或待核查结果，请先处理后再更换连接'};
    const saved=mainCtx.config.upsertNode({id:existing?.id||result.hostId,hostId:result.hostId,name:result.name,url:result.url,token:result.token});if(saved.ok===false)return saved;
    try { await mainCtx.remoteExecution.connect(saved.nodeId); } catch(error) { return {ok:false,code:error.code||'REMOTE_DISCONNECTED',message:'连接已保存；执行会话未建立：'+error.message}; }
    if(bindingStamp()!==expectedBindings)return {ok:false,code:'CLOUD_BINDING_CHANGED',message:'Bot 绑定在连接期间发生变化，请重新核查后选择'};
    const finalCheck = await mainCtx.cloudHostBindings.prepareHostChange({ state: () => mainCtx.currentState, config: mainCtx.config, remote: mainCtx.remoteExecution, tasks: () => mainCtx.board.list(), localScreen: id => mainCtx.screens.status(id), botIds: changingIds, isBusy: cloudBotBusy });
    finalCheck();
    // Reconnecting the same host does not migrate its Bot or re-import permissions.
    // An open desktop or a paused task must remain available for recovery.
    if (result.bots.every(remote => reusedIds.has(remote.id))) return {ok:true,nodeId:saved.nodeId,reused:true};
    const next=JSON.parse(JSON.stringify(mainCtx.currentState));
    for (const remote of result.bots) {
      if (reusedIds.has(remote.id)) continue;
      let bot=next.bots.find(b=>b.id===remote.id);
      if (!bot) {
        bot={id:remote.id,name:remote.name,avatar:'orbit',color:'#075BFF',persona:'云端执行 Bot，使用节点自己的模型与权限。',
          providerId:'node_unconfigured_'+mainCtx.crypto.createHash('sha256').update(remote.id).digest('hex').slice(0,16),model:'',agent:null,
          containerEnabled:false,permissionRevision:0,messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
        next.bots.push(bot);
      }
      if ((bot.toolsEnabled===true)!==(remote.toolsEnabled===true)) bot.permissionRevision=mainCtx.nextPermissionRevision(bot);
      bot.executionLocation='node';bot.nodeHostId=bot.nodeHostId||(mainCtx.config.nodeView().hostId===result.hostId?'':result.hostId);bot.toolsEnabled=remote.toolsEnabled===true;
    }
    const applied=applyImportedState(next, { allowLocationChange: true });
    if (!applied.ok) { await mainCtx.remoteExecution.disconnect(saved.nodeId); return applied; }
    mainCtx.sendWorkbench('state:changed',mainCtx.currentState);
    return {ok:true,nodeId:saved.nodeId};
  }

  function cloudBotBusy(id) {
    return (typeof mainCtx.streams !== 'undefined' && [...mainCtx.streams.values()].some(controller => controller.botId === id)) ||
      (typeof mainCtx.toolRuns !== 'undefined' && mainCtx.toolRuns.has(id)) || (typeof mainCtx.healthChecks !== 'undefined' && mainCtx.healthChecks.has(id)) ||
      (mainCtx.botById(id)?.executionLocation !== 'node' && typeof mainCtx.executorService !== 'undefined' && !!mainCtx.executorService?.inspect(id).busy);
  }

  function fleetBundle(mode) {
    return mainCtx.fleetLib.exportBundle(mainCtx.currentState, {
      mode: mode === 'full' ? 'full' : 'config',
      device: deviceName(),
      appVersion: mainCtx.app.getVersion()
    });
  }

  function applyImportedState(next, { allowLocationChange = false } = {}) {
    try {
      if (!next || !Array.isArray(next.bots) || next.bots.length > 500 || next.bots.some((b) => !b || !mainCtx.validBotId(b.id))) {
        return { ok: false, message: '配置包中的机器人数据无效' };
      }
      next = mainCtx.protectExecutorState(next, mainCtx.currentState, { allowLocationChange });
      next.bots.forEach((b) => {
        if ((/^agui:/.test(b.executorBinding?.executorId || '') || /^agui:/.test(b.harness || '')) && b.executionLocation && b.executionLocation !== 'local') {
          const old = mainCtx.currentState.bots.find(value => value.id === b.id);
          if (!old || old.executionLocation !== b.executionLocation) throw Object.assign(new Error('外部 AG-UI 仅支持本机位置，未导入云执行绑定。'), { code: 'AGUI_LOCAL_REQUIRED' });
        }
        mainCtx.store.ensureSpace(b.id);
      });
    } catch (e) { return { ok: false, code: e.code, message: '无法准备机器人空间：' + e.message }; }
    mainCtx.normalizePrimary(next);
    const saved = mainCtx.store.save(next);
    if (!saved.ok) return { ok: false, message: saved.message };
    // Durable success must remain success even if a runtime notification fails.
    try { mainCtx.replaceCurrentState(next); } catch (_) { mainCtx.currentState = next; mainCtx.syncReplySpeechContext(); }
    try { mainCtx.syncChannels(next.bots); } catch (e) {}
    return { ok: true };
  }

  function supervisionView() {
    if (!mainCtx.supervisor) return [];
    // Retain a host-owned stop control even when the originating plugin is gone.
    const teams = mainCtx.supervisor.activeTeamStops?.() || [];
    return teams.concat(mainCtx.supervisor.view()).map(m => {
      if (m.kind === 'orchestrator') return m;
      const sup = mainCtx.currentState.bots.find(b => b.id === m.supervisorBotId);
      const worker = mainCtx.currentState.bots.find(b => b.id === m.workerBotId);
      return { ...m, supervisorBotName: sup ? sup.name : m.supervisorBotId, workerBotName: worker ? worker.name : m.workerBotId,
        workerMissing: !worker, workerAgent: worker && worker.agent ? worker.agent.id || null : null };
    });
  }

  function getMarketFleetService() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.marketFleetService) mainCtx.marketFleetService = new mainCtx.MarketFleetService({
      root: mainCtx.path.join(APP_ROOT, 'vendor', 'fleet-market'), home: mainCtx.app.getPath('userData'),
      appVersion: mainCtx.app.getVersion(), getState: () => mainCtx.currentState,
      assertAllowed: () => {
        mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
        if (!profileIdle({ marketCommit: true })) throw Object.assign(new Error('请先等待或停止正在运行的任务，再更改市场模板。'), { code: 'MARKET_BUSY' });
      },
      commitState: next => {
        // Accepted preflight work is cancelled before commit when quit starts.
        // This gate is synchronous with Store.save: no ambiguous retry after a write.
        mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
        const result = applyImportedState(next);
        if (result.ok) { try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {} }
        return result;
      }
    });
    return mainCtx.marketFleetService;
  }

  async function openFleetMarket() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.marketDesktopHost) mainCtx.marketDesktopHost = new mainCtx.MarketDesktopHost({
      root: mainCtx.path.join(APP_ROOT, 'vendor', 'fleet-market'), home: mainCtx.app.getPath('userData'),
      service: getMarketFleetService(), BrowserWindow: mainCtx.BrowserWindow, session: mainCtx.session, shell: mainCtx.shell, assertAllowed: mainCtx.assertExecutionOpen
    });
    await mainCtx.marketDesktopHost.open();
    return { ok: true };
  }

  function stampName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function profileIdle({ marketCommit = false } = {}) {
    if (!marketCommit && mainCtx.marketFleetService?.isBusy()) return false;
    if (typeof mainCtx.officeRuntimeHost !== 'undefined' && mainCtx.officeRuntimeHost?.busy()) return false;
    if (typeof mainCtx.multiCodexHomeManager !== 'undefined' && mainCtx.multiCodexHomeManager?.isBusy()) return false;
    if (mainCtx.browserRecordingHost?.busy) return false;
    if (mainCtx.optionalRuntimePackManager?.status?.().some(p => p.downloading)) return false;
    return !mainCtx.executionClosing && !mainCtx.desktopPluginHost?.manager.busy() && !mainCtx.appRecording?.active && !mainCtx.capturePluginManager?.busy() && !mainCtx.gameRoomRecordingHost?.coordinator?.active && !mainCtx.gameSpaceService?.isBusy() && !mainCtx.gameMarket?.isBusy() && !mainCtx.projectWatchDesktop?.isBusy() && !(typeof mainCtx.localDiscoveryHost !== 'undefined' && mainCtx.localDiscoveryHost?.job) && !mainCtx.projectCollaborationHost?.isBusy() && !mainCtx.magpieManager?.isBusy() && !mainCtx.superterminalManager?.isBusy() && !mainCtx.supervisor?.state.missions.some(m => m.status === 'active') && !mainCtx.botServiceManager?.isBusy() && !mainCtx.cliBridgeHost().isBusy() && !mainCtx.feishuManager?.isBusy() && !mainCtx.weixinClawbotManager?.isBusy() && !mainCtx.streams.size && !mainCtx.toolRuns.size && !mainCtx.screenClaims.size && !mainCtx.healthChecks.size && !mainCtx.executions.size &&
      !(mainCtx.desktopSteering && mainCtx.desktopSteering.snapshot().lanes.some(lane => lane.activeStreamId || lane.pendingStreamId || lane.blocked)) &&
      !mainCtx.hub.chains.size && !mainCtx.hub.turns.size && !mainCtx.hub.pendingBindings.size && !mainCtx.cloudOnboarding?.active &&
      !mainCtx.board.list().some(t => ['queued', 'running'].includes(t.status) || t.remoteCancelPending || ['sending', 'unknown'].includes(t.remoteSubmission));
  }

  function profileRevision() {
    return mainCtx.crypto.createHash('sha256').update(JSON.stringify([mainCtx.currentState, mainCtx.config.data])).digest('hex');
  }

  function workspacePlans() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.workspacePlanImport) mainCtx.workspacePlanImport = mainCtx.createWorkspacePlanImport({
      home: mainCtx.app.getPath('userData'), getState: () => mainCtx.currentState, getConfig: () => mainCtx.config.data,
      getOrganization: mainCtx.getOrgWorkspaceService, isIdle: profileIdle,
      getOpenedWorkspace: async () => mainCtx.unifiedWorkspaceServicePromise ? await mainCtx.unifiedWorkspaceServicePromise : null,
      reservedBotIds: () => [...mainCtx.reservedBotIds(mainCtx.app.getPath('userData'), mainCtx.secrets.data, mainCtx.board.list()), ...mainCtx.retainedRecords(mainCtx.app.getPath('userData'), { taskOwner: mainCtx.taskOwnerStore }).botIds],
      commit: (state, configData) => {
        mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
        mainCtx.assertOrgWorkspaceCompatibility(mainCtx.app.getPath('userData'), state);
        mainCtx.commitProfile(mainCtx.app.getPath('userData'), { state, configData });
        mainCtx.config.data = configData; mainCtx.replaceCurrentState(state);
        mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      }
    });
    if (!mainCtx.workspacePlanReset) mainCtx.workspacePlanReset = mainCtx.createWorkspacePlanReset({ home: mainCtx.app.getPath('userData'), isIdle: profileIdle, requireExternalBackup: true });
    return { importer: mainCtx.workspacePlanImport, reset: mainCtx.workspacePlanReset };
  }

  function profileImportPlan(bundle, useImportedPrimary) {
    const records = mainCtx.retainedRecords(mainCtx.app.getPath('userData'), { taskOwner: mainCtx.taskOwnerStore });
    return mainCtx.metaProfile.planImport(bundle, mainCtx.currentState, mainCtx.config.data, { useImportedPrimary, applyPreferences: true,
      reservedBotIds: [...mainCtx.reservedBotIds(mainCtx.app.getPath('userData'), mainCtx.secrets.data, mainCtx.board.list()), ...records.botIds] });
  }

  async function blockProfileWrites() {
    mainCtx.profileWriteBlocked = true;
    mainCtx.executionClosing = true;
    await mainCtx.closeLocalDeliveryWorkflows();
    mainCtx.replySpeechHost?.stop();
    const hardwareCleanup = require('../hardware-runtime').settleHardwareCleanup([
      () => mainCtx.hardwareInputModes?.close(), () => mainCtx.hardwareRuntime?.close(), () => mainCtx.mobileWebManager?.close()]).then(() => mainCtx.voiceSpeechProvider?.close());
    // Observe early rejection while other owners drain, then propagate it below.
    hardwareCleanup?.catch(() => {});
    mainCtx.projectWatchDesktop?.close();
    mainCtx.supervisor?.close();
    if (mainCtx.board) mainCtx.board.close();
    if (mainCtx.hub) await mainCtx.hub.close().catch(() => {});
    await hardwareCleanup;
  }

  function getStudioVaults() {
    if (!mainCtx.studioVaults) {
      const { StudioVaults } = require('../studio-vaults');
      const { launchVault } = require('../vault-history-navigation');
      mainCtx.studioVaults = new StudioVaults({
        dataDir: mainCtx.app.getPath('userData'),
        focusCurrent: mainCtx.focusStudioWindow,
        launch: target => launchVault(target, { executable: process.execPath, appPath: mainCtx.app.getAppPath(), defaultApp: process.defaultApp === true, profileShareUrl: mainCtx.profileShareUrl })
      });
    }
    return mainCtx.studioVaults;
  }

  function profileWorkspaceTopology() {
    if (mainCtx.orgWorkspaceService) return { spaces: mainCtx.orgWorkspaceService.organizationSnapshot().spaces };
    const read = mainCtx.readExistingDashboardOrganization(mainCtx.app.getPath('userData'), mainCtx.currentState);
    return { spaces: read.organization?.spaces || [], ...(read.status === 'unavailable' ? { workspaceError: read.message } : {}) };
  }

  function profilePluginRequirements(botId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(botId)) throw new Error('Bot 配置标识无效。');
    const file = mainCtx.path.join(mainCtx.app.getPath('userData'), 'dsh', botId, 'profile.json');
    try {
      mainCtx.fs.lstatSync(file);
      if (mainCtx.fs.realpathSync(file) !== file) throw new Error('invalid profile path');
      const profile = mainCtx.readBoundedJson(file, 1024 * 1024);
      const plugins = profile.configuration?.plugins;
      if (profile.botId !== botId || !Array.isArray(plugins)) throw new Error('invalid plugin configuration');
      return plugins.map(plugin => ({
        kind: 'plugin', id: typeof plugin === 'string' ? plugin : plugin?.id, version: plugin?.version
      }));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw Object.assign(new Error(mainCtx.uiText('无法核对所选 Bot 的插件依赖。', 'Could not verify the selected Bot’s plugin dependencies.')),
        { code: 'PROFILE_PLUGIN_CONFIGURATION_UNAVAILABLE' });
    }
  }

  async function scopedProfileProjection(input, now) {
    const { project, normalizeSelection } = require('../profile-package');
    const selection = normalizeSelection(input);
    const topology = profileWorkspaceTopology();
    const wantsSpaces = selection.scope === 'vault' || selection.spaceIds.length > 0;
    if (wantsSpaces && topology.workspaceError) throw Object.assign(new Error(topology.workspaceError), { code: 'PROFILE_SCOPE_UNAVAILABLE' });
    const organization = wantsSpaces && topology.spaces.length ? await mainCtx.getOrgWorkspaceService() : null;
    mainCtx.assertExecutionOpen();
    return project({
      selection, state: mainCtx.currentState, config: mainCtx.config.data, appVersion: mainCtx.app.getVersion(),
      spaces: organization?.organizationSnapshot().spaces || topology.spaces,
      readWorkspace: spaceId => organization.profile({ spaceId }),
      readInstance: (spaceId, botId) => organization.instance({ spaceId, botId }),
      readRequirements: profilePluginRequirements,
      defaultProvider: { model: mainCtx.config.view().model }, now
    });
  }

  function writePortableProfile(file, document) {
    const body = JSON.stringify(document, null, 2) + '\n';
    if (Buffer.byteLength(body) > mainCtx.MAX_PROFILE_BYTES) throw Object.assign(new Error(
      mainCtx.uiText('配置包超过 16 MB，请缩小导出范围。', 'This profile exceeds 16 MB. Select a smaller scope.')), { code: 'PROFILE_PACKAGE_TOO_LARGE' });
    const staging = mainCtx.path.join(mainCtx.path.dirname(file), '.botstudio-profile-' + mainCtx.crypto.randomUUID());
    let fd;
    try {
      fd = mainCtx.fs.openSync(staging, 'wx', 0o600);
      mainCtx.fs.writeFileSync(fd, body);
      mainCtx.fs.fsyncSync(fd);
      try { mainCtx.fs.linkSync(staging, file); }
      catch (error) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(error.code)) throw error;
        mainCtx.fs.copyFileSync(staging, file, mainCtx.fs.constants.COPYFILE_EXCL);
      }
    } finally {
      if (fd !== undefined) {
        mainCtx.fs.closeSync(fd);
        mainCtx.fs.unlinkSync(staging);
      }
    }
  }

  async function profilePackageAction(action, request) {
    const { catalog, previewPackage } = require('../profile-package');
    try {
      if (action === 'catalog') {
        const { spaces, workspaceError } = profileWorkspaceTopology();
        return { ok: true, ...catalog(mainCtx.currentState, spaces), ...(workspaceError ? { workspaceError } : {}) };
      }
      if (action !== 'preview' && action !== 'export') return { ok: false,
        message: mainCtx.uiText('无法识别的配置操作。', 'Unknown profile action.') };
      const now = Date.now();
      let packageValue = await scopedProfileProjection(request?.selection, now);
      const preview = previewPackage(packageValue);
      if (action === 'preview') return { ok: true, ...preview };
  
      const destination = request?.destination;
      if (!['file', 'market'].includes(destination)) return { ok: false,
        message: mainCtx.uiText('请选择导出文件或市场草稿。', 'Choose a profile file or a market draft.') };
      const stale = () => ({ ok: false, code: 'PROFILE_PREVIEW_STALE',
        message: mainCtx.uiText('配置已更新，请刷新预览后导出。', 'The configuration has changed. Refresh the preview and try again.') });
      if (request.digest !== preview.digest) return stale();
      const draft = destination === 'market';
      const picked = await mainCtx.dialog.showSaveDialog(mainCtx.win, {
        title: draft ? mainCtx.uiText('保存市场草稿', 'Save market draft') : mainCtx.uiText('导出 Profile', 'Export profile'),
        defaultPath: draft ? 'Bot-Studio-Market-Draft.json' : 'Bot-Studio-Profile.json',
        filters: [{ name: 'Bot Studio Profile', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true };
      packageValue = await scopedProfileProjection(request.selection, now);
      if (previewPackage(packageValue).digest !== preview.digest) return stale();
      const document = draft ? await require('../profile-package-market').createMarketDraft(packageValue) : packageValue;
      if (draft && previewPackage(await scopedProfileProjection(request.selection, now)).digest !== preview.digest) return stale();
      mainCtx.assertExecutionOpen();
      writePortableProfile(picked.filePath, document);
      return { ok: true, path: picked.filePath, summary: preview.summary };
    } catch (error) {
      if (error.code === 'EEXIST') return { ok: false, code: error.code,
        message: mainCtx.uiText('文件名已存在，请另存为新文件。', 'A file with that name exists. Choose a new name.') };
      return { ok: false, code: error.code, message: error.code && !error.code.startsWith('E') ? error.message :
        mainCtx.uiText('无法保存 Profile，请检查所选配置或保存位置。', 'Could not save the profile. Check the selected configuration or destination.') };
    }
  }

  function profilePackageImporter() {
    if (mainCtx.scopedProfileImporter) return mainCtx.scopedProfileImporter;
    const { createProfilePackageImporter } = require('../profile-package-import');
    const home = mainCtx.app.getPath('userData');
    mainCtx.scopedProfileImporter = createProfilePackageImporter({
      home,
      getState: () => mainCtx.currentState,
      getConfig: () => mainCtx.config.data,
      getOrganization: mainCtx.getOrgWorkspaceService,
      isIdle: profileIdle,
      reservedBotIds: () => [
        ...mainCtx.reservedBotIds(home, mainCtx.secrets.data, mainCtx.board.list()),
        ...mainCtx.retainedRecords(home, { taskOwner: mainCtx.taskOwnerStore }).botIds
      ],
      commit: async (state, configData) => {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const ownerRevision = mainCtx.currentState.ownerSettingsRevision || 0;
        if (!Number.isSafeInteger(ownerRevision) || ownerRevision < 0 || ownerRevision >= Number.MAX_SAFE_INTEGER) {
          throw Object.assign(new Error('配置版本无法更新。'), { code: 'PROFILE_PACKAGE_RECOVERY_REQUIRED' });
        }
        state.ownerSettingsRevision = ownerRevision + 1;
        mainCtx.assertOrgWorkspaceCompatibility(home, state);
        try {
          const preflight = mainCtx.preflightUnifiedProfile({ home });
          if (!preflight.recoveryAllowed) throw Object.assign(new Error('配置事务尚未就绪。'), { code: 'META_PROFILE_RECOVERY_REQUIRED' });
          mainCtx.recoverProfileTransaction(home);
          mainCtx.commitProfile(home, { state, configData });
        } catch (error) {
          if (error.code === 'META_PROFILE_RECOVERY_REQUIRED' || mainCtx.fs.existsSync(mainCtx.path.join(home, '.meta-profile-transaction.json'))) {
            await blockProfileWrites();
          }
          throw error;
        }
        mainCtx.config.data = configData;
        mainCtx.replaceCurrentState(state);
        mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      }
    });
    return mainCtx.scopedProfileImporter;
  }

  function packageImportSummary(packageValue) {
    return mainCtx.uiText('包含 ', 'Contains ') + packageValue.profile.bots.length + mainCtx.uiText(' 个 Bot 和 ', ' Bots and ') +
      packageValue.workspaces.length + mainCtx.uiText(' 个工作空间。', ' workspaces.');
  }

  function packageImportRoleDetails({ botRoles, executorRequirements }) {
    const harnessNames = { dsh: 'DSH', pi: 'Pi', legacy: 'Legacy' };
    const lines = botRoles.map(bot => [
      [bot.name, ...bot.roles, mainCtx.uiText('默认 ', 'Default ') + harnessNames[bot.harness]].join(' · '),
      bot.instructions,
      bot.skills.length ? mainCtx.uiText('技能 ', 'Skills ') + bot.skills.join(', ') + (bot.moreSkills ? ` +${bot.moreSkills}` : '') : ''
    ].filter(Boolean).join('\n'));
    if (executorRequirements.length) lines.push(mainCtx.uiText('需在本机连接的执行器 ', 'Executors to connect locally ') + executorRequirements.join(', '));
    return lines;
  }

  async function importScopedProfile(packageValue, { confirmed = false, profileSource } = {}) {
    try {
      const importer = profilePackageImporter();
      const preview = importer.preview(packageValue, { profileSource });
      if (!preview.ok) return preview;
      if (!confirmed) {
        const details = require('../profile-package').previewPackage(packageValue);
        const action = preview.resuming ? mainCtx.uiText('继续导入', 'Continue import') : mainCtx.uiText('导入', 'Import');
        const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, {
          type: 'question',
          title: mainCtx.uiText('导入 Profile', 'Import profile'),
          message: preview.duplicate ? mainCtx.uiText('核对此前导入的配置？', 'Review the previous import?') :
            mainCtx.uiText('将这份配置导入当前资料库？', 'Import this profile into the current Vault?'),
          detail: [packageImportSummary(packageValue), ...packageImportRoleDetails(details),
            ...details.warnings.map((warning, index) => mainCtx.uiText(warning, details.warningsEn[index])),
            mainCtx.uiText('模型与执行器需在本机连接。', 'Connect local models and executors here.')].join('\n\n'),
          buttons: [mainCtx.uiText('取消', 'Cancel'), action], defaultId: 0, cancelId: 0, noLink: true
        });
        if (answer.response !== 1) return { ok: false, canceled: true };
      }
      mainCtx.assertExecutionOpen();
      const result = await importer.apply({ previewToken: preview.previewToken });
      return { ...result, ...(result.ok ? { profilePackage: true,
        roleOnly: packageValue.scope === 'custom' && packageValue.workspaces.length === 0,
        botIds: Object.values(result.report.botIdMap).filter(id => result.state.bots.some(bot => bot.id === id)) } : {}) };
    } catch (error) {
      return { ok: false, code: error.code, message: error.message };
    }
  }

  async function importProfileIntoNewVault(name, bundle, packageValue, { profileSource, verifySource } = {}) {
    const validated = mainCtx.metaProfile.validateProfile(bundle);
    if (!validated.ok) return { ok: false, code: validated.code,
      message: mainCtx.uiText('新资料库需要 Bot Studio Meta Profile JSON。旧版配置包和空间方案可导入当前资料库。',
        'A new Vault requires a Bot Studio Meta Profile JSON. Older packages and workspace plans can be imported into the current Vault.') };
    if (!bundle.bots.length) return { ok: false, message: mainCtx.uiText('这份 Profile 没有 Bot。', 'This profile contains no Bots.') };
    const primary = require('../studio-vaults').vaultImportPrimary(bundle);
    const sidebarHidden = require('../bot-import-visibility').importedHiddenBotIds(bundle.bots, bundle.preferences.hiddenBotIds, primary.id);
    const visibilityNotice = sidebarHidden?.length ? mainCtx.uiText(
      '\n侧栏隐藏的 Bot 会一并导入，之后可在「隐藏空间」恢复显示。', '\nSidebar-hidden Bots are included. You can show them again under Hidden Bots.') : '';
    const primaryNotice = mainCtx.uiText('\n主 Bot「', '\nMain Bot “') + primary.name +
      mainCtx.uiText('」拥有组织管理、屏幕和容器权限。', '” has organization management, screen, and container access.');
    const summary = packageValue ? [packageImportSummary(packageValue),
      ...packageImportRoleDetails(require('../profile-package').previewPackage(packageValue)),
      mainCtx.uiText('模型、渠道与本机执行器需重新连接。', 'Reconnect models, channels, and local agents.')].join('\n\n') :
      mainCtx.uiText('将导入 ', 'Import ') + bundle.bots.length + mainCtx.uiText(' 个 Bot 到新资料库。模型密钥、渠道与本机执行器需要重新连接。', ' Bots into the new Vault. Reconnect model keys, channels, and local agents.');
    const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, {
      type: 'question', title: mainCtx.uiText('新建工作资料库', 'Create a workspace Vault'),
      message: mainCtx.uiText('创建「', 'Create “') + name + mainCtx.uiText('」并打开？', '” and open it?'),
      detail: summary + primaryNotice + visibilityNotice,
      buttons: [mainCtx.uiText('取消', 'Cancel'), mainCtx.uiText('创建并打开', 'Create and open')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (answer.response !== 1) return { ok: false, canceled: true };
    if (verifySource) await verifySource();
    mainCtx.assertExecutionOpen();
    let created;
    try {
      const initializeOrganization = packageValue?.workspaces.length
        ? options => require('../profile-package-import').initializePackageOrganization({ ...options, workspaces: packageValue.workspaces })
        : undefined;
      created = await getStudioVaults().create(name, bundle, { initializeOrganization, profileSource, profilePackage: packageValue });
    }
    catch (error) { return { ok: false, code: error.code,
      message: error.message || mainCtx.uiText('无法创建资料库。', 'Could not create the Vault.') }; }
    let activation = 'requested';
    try { mainCtx.assertExecutionOpen(); await getStudioVaults().open(created.vaultId); }
    catch (_) { activation = 'failed'; }
    return { ok: true, vaultCreated: true, vaultId: created.vaultId, vaultName: created.vaultName, bots: created.bots, hiddenBots: created.hiddenBots || 0, activation };
  }

  async function profileShareAction(action, input) {
    try {
      mainCtx.shareProfile ||= require('../profile-share-desktop').createProfileShareDesktop({
        getClient: mainCtx.platformAccount, project: scopedProfileProjection,
        importCurrent: (value, profileSource) => importScopedProfile(value, { confirmed: true, profileSource }),
        importNew: (name, value, profileSource, verifySource) => importProfileIntoNewVault(name, value.profile, value, {profileSource, verifySource}),
        readVaults: () => getStudioVaults().list(),
        validateVaultName: require('../studio-vaults').validateVaultName, assertOpen: mainCtx.assertExecutionOpen
      });
      const result = await mainCtx.shareProfile(action, input);
      return { ok: true, ...result };
    } catch (error) {
      const cloudCode = error.response?.error;
      const code = error.status === 413 ? 'PROFILE_SHARE_TOO_LARGE' :
        cloudCode === 'profile_share_unavailable' ? 'PROFILE_SHARE_UNAVAILABLE' :
          cloudCode === 'profile_share_conflict' ? 'PROFILE_SHARE_CONFLICT' : error.code;
      const messages = {
        PROFILE_SHARE_INVALID: ['请输入完整的 Bot Studio 分享链接。', 'Enter the complete Bot Studio share link.'],
        PROFILE_SHARE_ORIGIN: ['此链接不属于已配置的 Bot Studio 分享服务。', 'This link is from a different Bot Studio sharing service.'],
        PROFILE_SHARE_UNAVAILABLE: ['链接已过期、撤销或无法使用。请向分享者索取新链接。', 'This link has expired or is unavailable. Ask the sender for a new link.'],
        PROFILE_SHARE_PREVIEW_EXPIRED: ['预览已过期，请重新预览链接。', 'This preview expired. Preview the link again.'],
        PROFILE_SHARE_TOO_LARGE: ['分享链接最多支持 1.5 MB，请缩小范围或保存为文件。', 'Share links support up to 1.5 MB. Select less content or save a file.'],
        PROFILE_SHARE_VAULT_UNAVAILABLE: ['当前无法创建新资料库，可以导入现有资料库。', 'A new Vault is unavailable. Choose the current Vault.'],
        PROFILE_SHARE_BUSY: ['正在处理此导入，请稍等。', 'This import is in progress.'],
        PROFILE_SHARE_CONFLICT: ['此分享请求已变化，请返回并重新生成链接。', 'This share request changed. Go back and create a new link.'],
        PROFILE_PREVIEW_STALE: ['配置已更新，请刷新预览。', 'The configuration changed. Refresh the preview.'],
        PLATFORM_SIGN_IN_REQUIRED: ['登录 Bot Studio 账号后即可生成或管理分享链接。', 'Sign in to Bot Studio to create or manage links.'],
        PLATFORM_NOT_CONFIGURED: ['分享服务尚未配置。', 'A sharing service is not configured.'],
        PLATFORM_OFFLINE: ['无法连接分享服务。请检查网络后重试。', 'Could not reach the sharing service. Check your connection and retry.']
      };
      const message = Object.hasOwn(messages, code) ? messages[code] : cloudCode === 'not_found' ?
        ['分享服务尚未开放，可以保存 Profile 文件。', 'Sharing is unavailable. You can save a Profile file.'] :
        ['分享请求未完成。请稍后重试。', 'Sharing could not be completed. Try again.'];
      return { ok: false, code: code || 'PROFILE_SHARE_FAILED', message: mainCtx.uiText(...message) };
    }
  }

  function readTranscriptShareBot(botId) {
    const bot = mainCtx.validBotId(botId) && mainCtx.botById(botId);
    if (!bot || mainCtx.currentState.activeId !== botId || mainCtx.currentState.botMode === 'space' || mainCtx.currentState.view !== 'chat') {
      throw Object.assign(new Error('TRANSCRIPT_SHARE_SCOPE'), { code: 'TRANSCRIPT_SHARE_SCOPE' });
    }
    let saved;
    try { saved = JSON.parse(mainCtx.fs.readFileSync(mainCtx.store.file, 'utf8')); } catch (_) {}
    const diskBot = saved?.bots?.find(value => value.id === botId);
    if (saved?.activeId !== botId || saved.botMode === 'space' || saved.view !== 'chat' ||
        diskBot?.name !== bot.name || JSON.stringify(diskBot?.messages) !== JSON.stringify(bot.messages)) {
      throw Object.assign(new Error('TRANSCRIPT_SHARE_PREVIEW_STALE'), { code: 'TRANSCRIPT_SHARE_PREVIEW_STALE' });
    }
    return diskBot;
  }

  async function transcriptShareAction(action, input) {
    try {
      mainCtx.shareTranscript ||= require('../transcript-share').createTranscriptShareDesktop({
        getClient: mainCtx.platformAccount, readBot: readTranscriptShareBot, assertOpen: mainCtx.assertExecutionOpen
      });
      return { ok: true, ...await mainCtx.shareTranscript(action, input) };
    } catch (failure) {
      const code = {
        transcript_share_unavailable: 'TRANSCRIPT_SHARE_UNAVAILABLE',
        transcript_share_conflict: 'TRANSCRIPT_SHARE_CONFLICT',
        not_found: 'TRANSCRIPT_SHARE_UNAVAILABLE'
      }[failure.response?.error] || {
        PLATFORM_SIGN_IN_REQUIRED: 'TRANSCRIPT_SHARE_SIGN_IN',
        PLATFORM_NOT_CONFIGURED: 'TRANSCRIPT_SHARE_UNAVAILABLE',
        PLATFORM_OFFLINE: 'TRANSCRIPT_SHARE_NETWORK'
      }[failure.code] || (failure.status === 413 ? 'TRANSCRIPT_SHARE_TOO_LARGE' : failure.code);
      const messages = {
        TRANSCRIPT_SHARE_SCOPE: ['请在当前个人 Bot 的对话里打开分享。', 'Open sharing in the current personal Bot chat.'],
        TRANSCRIPT_SHARE_EMPTY: ['这段对话还没有可分享的文字消息。', 'This conversation has no shareable messages yet.'],
        TRANSCRIPT_SHARE_PREVIEW_STALE: ['对话已变化或预览已到期，请重新预览。', 'The chat changed or the preview expired. Preview it again.'],
        TRANSCRIPT_SHARE_SIGN_IN: ['请登录 Bot Studio 账号后分享。', 'Sign in to Bot Studio to share.'],
        TRANSCRIPT_SHARE_TOO_LARGE: ['这段对话超过分享上限，请缩小范围。', 'Select fewer messages to stay within the share limit.'],
        TRANSCRIPT_SHARE_UNAVAILABLE: ['当前分享服务尚未启用。', 'Conversation sharing is unavailable.'],
        TRANSCRIPT_SHARE_CONFLICT: ['本次分享请求已变化，请重新预览。', 'This share request changed. Preview it again.'],
        TRANSCRIPT_SHARE_NETWORK: ['无法连接分享服务，请重试。', 'Could not reach the sharing service. Try again.']
      };
      const message = Object.hasOwn(messages, code) ? messages[code] : ['分享请求未完成，请重试。', 'Sharing could not be completed. Try again.'];
      return { ok: false, code: typeof code === 'string' ? code : 'TRANSCRIPT_SHARE_FAILED', error: mainCtx.uiText(...message) };
    }
  }

  function getGuestRoomDesktop() {
    mainCtx.guestRoomDesktop ||= require('../guest-room-desktop').createGuestRoomDesktop({
      getClient: mainCtx.platformAccount, getBots: () => mainCtx.currentState.bots, assertOpen: mainCtx.assertExecutionOpen,
      model: mainCtx.createHumanTeamModel({ getBot: mainCtx.botById, getApi: bot => mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId)),
        assertOpen: mainCtx.assertExecutionOpen })
    });
    return mainCtx.guestRoomDesktop;
  }

  async function guestRoomAction(action, input) {
    try { return { ok: true, ...await getGuestRoomDesktop().action(action, input) }; }
    catch (failure) {
      const code = failure.response?.error || failure.code || 'ROOM_FAILED';
      const messages = {
        ROOM_BOT_UNAVAILABLE: ['请为本机 Bot 连接可用的模型。', 'Connect this local Bot to a model.'],
        ROOM_PAIRING_INVALID: ['请粘贴此服务生成的完整 Bot 连接链接。', 'Paste the complete Bot connection link from this service.'],
        PLATFORM_SIGN_IN_REQUIRED: ['请登录 Bot Studio 账号后继续。', 'Sign in to Bot Studio to continue.'],
        PLATFORM_OFFLINE: ['房间服务暂时无法连接。', 'The room service is temporarily offline.'],
        room_unavailable: ['房间已失效或你没有访问权限。', 'This room is unavailable.'],
        room_permission_denied: ['你当前没有这项房间权限。', 'Your room role cannot do this.'],
        room_invalid_cursor: ['聊天记录已更新，正在重新连接。', 'The conversation changed. Reconnect to resume.']
      };
      return { ok: false, code, error: mainCtx.uiText(...(Object.hasOwn(messages, code) ? messages[code] :
        ['房间操作未完成，请重试。', 'This room action could not be completed. Try again.'])) };
    }
  }

  async function importMetaProfile(req) {
    const createVault = req?.vaultName !== undefined;
    let vaultName;
    if (createVault) {
      try {
        const { validateVaultName } = require('../studio-vaults');
        vaultName = validateVaultName(req.vaultName);
        if (req.path !== undefined || req.json !== undefined || !getStudioVaults().list().canCreate) {
          return { ok: false, message: mainCtx.uiText('请通过本窗口选择要导入的配置文件。', 'Choose the profile file through this window.') };
        }
      } catch (error) { return { ok: false, code: error.code, message: error.message }; }
    } else if (!profileIdle()) return { ok: false, message: '请先停止任务、对话和健康检测，再导入配置。' };
    const revision = createVault ? null : profileRevision();
    let bundle = req && req.json;
    if (bundle) {
      try { if (Buffer.byteLength(JSON.stringify(bundle)) > mainCtx.MAX_PROFILE_BYTES) throw new Error(); }
      catch (_) { return { ok: false, message: '配置文件超过 16 MB 或格式无效。' }; }
    } else {
      let file = req && req.path;
      if (!file) {
        const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('导入 Bot Studio 配置', 'Import Bot Studio Profile'), properties: ['openFile'],
          filters: [{ name: 'Bot Studio Meta Profile / Fleet', extensions: ['json'] }] });
        if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
        file = picked.filePaths[0];
      }
      try { bundle = mainCtx.readProfileFile(file); }
      catch (error) { return { ok: false, message: error.message }; }
    }
    const scoped = require('../profile-package');
    if (scoped.isPackageDocument(bundle)) {
      let packageValue;
      try { packageValue = scoped.readPackageDocument(bundle); }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
      return createVault ? importProfileIntoNewVault(vaultName, packageValue.profile, packageValue) : importScopedProfile(packageValue);
    }
    if (createVault) return importProfileIntoNewVault(vaultName, bundle);
    // Space recommendations use an editable, inert preview through this entry.
    if (bundle?.schemaVersion === 'mate.workflow-plan/0.4') {
      try { return { ok: true, workspacePlan: workspacePlans().importer.preview(bundle) }; }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    }
    // The previous Fleet format remains available through this same entry.
    const legacy = typeof bundle?.schema === 'string' && bundle.schema.startsWith('openbot.fleet/');
    let preview;
    try { preview = legacy ? mainCtx.fleetLib.importBundle(bundle, mainCtx.currentState, { strategy: 'merge' }) : profileImportPlan(bundle, true); }
    catch (error) { return { ok: false, message: error.message }; }
    if (!preview.ok) return { ok: false, message: preview.message || '配置文件无效。' };
    const report = preview.report;
    const primary = !legacy && bundle.bots.find(bot => bot.id === bundle.primaryBotId);
    const detail = legacy ? mainCtx.uiText('这是旧版 Fleet 配置包，将按原合并规则导入。它可能包含记忆内容，请只使用可信文件。', 'This legacy Fleet profile uses the original merge rules and may contain memories. Import only a trusted file.') :
      mainCtx.uiText('新增 ', 'Add ') + report.counts.bots + mainCtx.uiText(' 个 Bot、', ' Bots and ') + report.counts.profiles + mainCtx.uiText(' 个模型连接；保留现有 Bot 和资料。\n', ' model connections. Existing Bots and data are kept.\n') +
      mainCtx.uiText('屏幕权限 ', 'Screen access: ') + report.counts.screenEnabled + mainCtx.uiText(' 个，容器权限 ', '; container access: ') + report.counts.containerEnabled + mainCtx.uiText(' 个。\n', '.\n') +
      mainCtx.uiText('模型 Key、渠道凭据和本机智能体需重新配置；原机器绑定不会自动连接。\n', 'Reconnect model keys, channels, and local agents. Previous machine bindings do not connect automatically.\n') +
      mainCtx.uiText('人设和技能是自由文本，导入前请确认文件来源。', 'Personas and skills contain free-form instructions. Check the source before importing.');
    const visibilityNotice = report.importedHiddenBotIds?.length ? mainCtx.uiText(
      '\n侧栏隐藏的 Bot 会一并导入，之后可在「隐藏空间」恢复显示。', '\nSidebar-hidden Bots are included. You can show them again under Hidden Bots.') : '';
    const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, { type: 'question', title: mainCtx.uiText('导入 Bot Studio 配置', 'Import Bot Studio Profile'), message: mainCtx.uiText('确认导入这份配置？', 'Import this profile?'), detail: detail + visibilityNotice,
      buttons: [mainCtx.uiText('取消', 'Cancel'), mainCtx.uiText('导入', 'Import')], defaultId: 0, cancelId: 0, noLink: true,
      ...(!legacy && primary ? { checkboxLabel: mainCtx.uiText('使用 ', 'Use ') + primary.name + mainCtx.uiText(' 作为主 Bot（拥有组织管理、屏幕及容器能力）', ' as Main Bot (organization, screen, and container access)'), checkboxChecked: true } : {}) });
    if (answer.response !== 1) return { ok: false, canceled: true };
    if (!profileIdle() || profileRevision() !== revision) return { ok: false, message: '预览期间配置或任务已变化，请重新导入。' };
    if (legacy) {
      const applied = applyImportedState(preview.state);
      return applied.ok ? { ok: true, state: mainCtx.currentState, report, legacy: true } : applied;
    }
    let planned;
    try { planned = profileImportPlan(bundle, primary ? answer.checkboxChecked : false); }
    catch (error) { return { ok: false, message: error.message }; }
    if (!planned.ok) return { ok: false, message: planned.message };
    try { mainCtx.assertOrgWorkspaceCompatibility(mainCtx.app.getPath('userData'), planned.state); }
    catch (error) { return { ok: false, code: error.code, message: error.message }; }
    try {
      // Recover completed cleanup from a prior successful import before another commit.
      const profilePreflight = mainCtx.preflightUnifiedProfile({ home: mainCtx.app.getPath('userData') });
      if (!profilePreflight.recoveryAllowed) throw Object.assign(new Error('升级事务尚未完成'), { code: 'PROFILE_OWNER_INTEGRITY_REQUIRED' });
      mainCtx.recoverProfileTransaction(mainCtx.app.getPath('userData'));
    } catch (_) {
      await blockProfileWrites();
      return { ok: false, message: '配置恢复未完成，已停止执行和写入。请重启 Bot Studio 后再操作。' };
    }
    try {
      mainCtx.settingsCommitContext.assertCurrent();
      mainCtx.commitProfile(mainCtx.app.getPath('userData'), { state: planned.state, configData: planned.configData });
    } catch (error) {
      if (error.code === 'META_PROFILE_RECOVERY_REQUIRED' || mainCtx.fs.existsSync(mainCtx.path.join(mainCtx.app.getPath('userData'), '.meta-profile-transaction.json'))) await blockProfileWrites();
      return { ok: false, message: mainCtx.profileWriteBlocked ? '配置恢复未完成，已停止执行和写入。请重启 Bot Studio。' : '导入未成功，原有配置保持不变。请检查数据目录后重试。' };
    }
    mainCtx.config.data = planned.configData;
    mainCtx.replaceCurrentState(planned.state);
    try { mainCtx.syncChannels(mainCtx.currentState.bots); } catch (_) {}
    mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
    return { ok: true, state: mainCtx.currentState, report: planned.report, metaProfile: true };
  }

  function getMobileWebManager() {
    if (!mainCtx.mobileWebManager) {
      let publishedState = mainCtx.currentState;
      mainCtx.mobileWebManager = require('../mobile-web-manager').createMobileWebManager({
        home: mainCtx.app.getPath('userData'), webRoot: mainCtx.path.join(APP_ROOT, 'mobile-web'),
        inputArbiter: mainCtx.voiceInputArbiter, speechProvider: mainCtx.getVoiceSpeechProvider(),
        recognize: require('../native-mobile-voice-asr').createNativePcmRecognizer().recognize,
        getState: () => mainCtx.currentState,
        changed: status => {
          mainCtx.sendWorkbench('mobile-web:changed', status);
          if (mainCtx.mobileWebManager) mainCtx.sendWorkbench('native-voice:changed', mainCtx.mobileWebManager.nativeStatus());
        },
        hostOptions: {
          assertOpen: mainCtx.assertExecutionOpen,
          saveState: next => {
            mainCtx.assertExecutionOpen();
            const saved = mainCtx.store.save(next);
            if (saved.ok) mainCtx.replaceCurrentState(next);
            return saved;
          },
          prepareMessages: bot => require('../context').assemble(bot, mainCtx.desktopContextOptions(bot)),
          acceptChat: (event, req, authorize, observeReceipt) => mainCtx.acceptDesktopChat(event, req, false, authorize, observeReceipt),
          stopChat: streamId => mainCtx.stopDesktopChat(streamId),
          snapshot: () => mainCtx.desktopSteering.snapshot(),
          onChange: () => {
            if (publishedState !== mainCtx.currentState) {
              publishedState = mainCtx.currentState;
              mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
            }
          }
        }
      });
    }
    return mainCtx.mobileWebManager;
  }

  async function handleMobileWebAction(request) {
    const invalid = () => { throw Object.assign(new Error('手机连接参数无效。'), { code: 'MOBILE_INVALID' }); };
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).some(key => !['action', 'input'].includes(key))) invalid();
    const fields = { start: ['address'], stop: [], pair: ['botIds'], revoke: ['deviceId'], 'clear-pairing': [], 'export-certificate': [] };
    if (!Object.hasOwn(fields, request.action)) invalid();
    const input = request.input === undefined ? {} : request.input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields[request.action].includes(key))) invalid();
    if (request.action === 'start' && (typeof input.address !== 'string' || !require('node:net').isIPv4(input.address))) invalid();
    if (request.action === 'pair' && (!Array.isArray(input.botIds) || !input.botIds.length || input.botIds.length > 100 || input.botIds.some(id => !mainCtx.validBotId(id)))) invalid();
    if (request.action === 'revoke' && (typeof input.deviceId !== 'string' || input.deviceId.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(input.deviceId))) invalid();
    if (!['stop', 'clear-pairing'].includes(request.action)) mainCtx.assertExecutionOpen();
    const manager = getMobileWebManager();
    switch (request.action) {
      case 'start': return manager.start(input.address);
      case 'stop': return manager.stop();
      case 'pair': return manager.pair(input.botIds);
      case 'revoke': return manager.revoke(input.deviceId);
      case 'clear-pairing': return manager.clearPairing();
      case 'export-certificate': {
        const certificate = manager.publicCertificate();
        const picked = await mainCtx.dialog.showSaveDialog(mainCtx.win, { title: '导出手机连接公开证书', defaultPath: 'Bot-Studio-Mobile-CA.cer',
          filters: [{ name: '公开 CA 证书', extensions: ['cer'] }] });
        if (picked.canceled || !picked.filePath) return { ok: true, canceled: true };
        mainCtx.assertExecutionOpen();
        mainCtx.fs.writeFileSync(picked.filePath, certificate, { mode: 0o600 });
        return { ok: true };
      }
    }
  }

  function getHistoryNavigation() {
    if (mainCtx.historyNavigation) return mainCtx.historyNavigation;
    const {VaultHistoryLibrary} = require('../vault-history-library');
    const {VaultHistoryNavigation, launchVault} = require('../vault-history-navigation');
    const dataDir = mainCtx.app.getPath('userData');
    const library = new VaultHistoryLibrary({dataDir});
    mainCtx.historyNavigation = new VaultHistoryNavigation({
      dataDir, library, launch: target => launchVault(target, {
        executable:process.execPath, appPath:mainCtx.app.getAppPath(), defaultApp:process.defaultApp === true, profileShareUrl: mainCtx.profileShareUrl
      }),
      verify: async (ids, target) => {
        mainCtx.assertExecutionOpen();
        const service = await mainCtx.getUnifiedWorkspaceService();
        const thread = service.thread('personal', ids.threadId);
        if (thread.botRef?.id !== target.botRef.id || service.botId('personal', thread.botRef) !== target.botId) {
          throw Object.assign(new Error('所属 Bot 已变更，请重新搜索'), {code:'VAULT_BOT_CHANGED'});
        }
        if (ids.messageId !== null) {
          const page = service.readImportedHistory({spaceId:'personal',scopeRevision:0,threadId:ids.threadId,anchor:ids.messageId});
          const item = page.items.find(row => row.id === ids.messageId);
          if (!item || (ids.snapshot && ids.snapshot !== page.snapshot) || (ids.query && !item.text.includes(ids.query))) {
            throw Object.assign(new Error('原消息已变更，请重新搜索'), {code:'VAULT_MESSAGE_CHANGED'});
          }
        }
        if (!mainCtx.win || mainCtx.win.isDestroyed()) mainCtx.createWindow();
      },
      cancelDisplay: payload => {
        if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.sendWorkbench('vault-history:target-cancelled', payload);
      },
      focusSearch: () => {
        if (!mainCtx.win || mainCtx.win.isDestroyed()) throw new Error('搜索窗口已关闭');
        mainCtx.showWindowSafely(mainCtx.win);
        mainCtx.sendWorkbench('vault-history:return', {});
      },
      show: payload => {
        if (!mainCtx.win || mainCtx.win.isDestroyed()) throw new Error('目标窗口已关闭');
        mainCtx.showWindowSafely(mainCtx.win);
        mainCtx.sendWorkbench('vault-history:target', payload);
      }
    });
    return mainCtx.historyNavigation;
  }

  function searchLocalVaults(input) {
    const {Worker} = require('node:worker_threads');
    if (typeof input.query !== 'string' || !input.query.trim() || [...input.query].length > 200 ||
        input.query.includes('\0') || (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 32768)) ||
        (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50))) {
      throw Object.assign(new Error('搜索词无效'), {code:'UW_INVALID_INPUT'});
    }
    if (mainCtx.historySearchWorker) void mainCtx.historySearchWorker.terminate();
    const job = new Worker(mainCtx.path.join(APP_ROOT, 'src', 'vault-history-search-worker.js'), {
      workerData:{dataDir:mainCtx.app.getPath('userData'), search:{query:input.query.trim(), limit:input.limit ?? 20, cursor:input.cursor}}
    });
    mainCtx.historySearchWorker = job;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { void job.terminate(); }, 20000);
      job.once('message', reply => {
        if (mainCtx.historySearchWorker === job) resolve(reply);
        else reject(Object.assign(new Error('已更新搜索词'), {code:'CANCELLED'}));
      });
      job.once('error', reject);
      job.once('exit', () => {
        clearTimeout(timer);
        if (mainCtx.historySearchWorker === job) mainCtx.historySearchWorker = null;
        reject(Object.assign(new Error('搜索已中止'), {code:'CANCELLED'}));
      });
    });
  }


  return {
    deviceName,
    vaultDir,
    getVault,
    nodeRoutes,
    nodeClient,
    cloudChoices,
    cloudMaterial,
    cloudConnect,
    cloudBotBusy,
    fleetBundle,
    applyImportedState,
    supervisionView,
    getMarketFleetService,
    openFleetMarket,
    stampName,
    profileIdle,
    profileRevision,
    workspacePlans,
    profileImportPlan,
    blockProfileWrites,
    getStudioVaults,
    profileWorkspaceTopology,
    profilePluginRequirements,
    scopedProfileProjection,
    writePortableProfile,
    profilePackageAction,
    profilePackageImporter,
    packageImportSummary,
    packageImportRoleDetails,
    importScopedProfile,
    importProfileIntoNewVault,
    profileShareAction,
    readTranscriptShareBot,
    transcriptShareAction,
    getGuestRoomDesktop,
    guestRoomAction,
    importMetaProfile,
    getMobileWebManager,
    handleMobileWebAction,
    getHistoryNavigation,
    searchLocalVaults,
  };
}

module.exports = { createProfileVaultOpsDomain };
