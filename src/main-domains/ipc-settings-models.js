'use strict';

function registerSettingsModelsIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  const ipcMain = deps.ipcMain || mainCtx.ipcMain;
  const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));

  const cloudHandle = fn => async (_e, req) => {
      try { mainCtx.assertExecutionOpen(); return await fn(req || {}); }
      catch(error) {
        let message=String(error.message || '云端操作没有完成');
        const hidden=[...mainCtx.config.nodeConfigs().map(n=>n.token),...(mainCtx.config.data.profiles || []).map(p=>p.apiKey),mainCtx.config.data.apiKey].filter(Boolean);
        for(const value of hidden)for(const secret of [String(value),encodeURIComponent(String(value))])message=message.split(secret).join('[redacted]');
        return {ok:false,code:error.code || 'CLOUD_SETUP_FAILED',message};
      }
    };
  handle('cloud:choices', cloudHandle(() => mainCtx.cloudOnboarding.choices()));
  handle('cloud:inspect', cloudHandle(req => mainCtx.cloudOnboarding.inspect(req)));
  handle('cloud:prepare', cloudHandle(req => mainCtx.cloudOnboarding.prepare(req)));
  handle('cloud:deploy', cloudHandle(req => mainCtx.cloudOnboarding.deploy(req)));
  handle('cloud:tunnel', cloudHandle(req => mainCtx.cloudOnboarding.startTunnel({ target: req.target, remotePort: req.remotePort })));
  handle('cloud:review', cloudHandle(req => mainCtx.cloudOnboarding.review(req)));
  handle('cloud:finish', cloudHandle(req => mainCtx.cloudOnboarding.finish(req)));
  handle('cloud:cancel', cloudHandle(() => mainCtx.cloudOnboarding.cancel()));
  handle('node:get', (_e, req) => mainCtx.config.nodeView(req?.nodeId));
  const hostChange = botIds => mainCtx.cloudHostBindings.prepareHostChange({ state: () => mainCtx.currentState, config: mainCtx.config,
      remote: mainCtx.remoteExecution, tasks: () => mainCtx.board.list(), localScreen: id => mainCtx.screens.status(id), botIds,
      isBusy: mainCtx.cloudBotBusy });
  const publishHostChange = () => {
      mainCtx.remoteTaskProjection.clear();
      mainCtx.sendWorkbench('node:execution-status', mainCtx.remoteExecution.status());
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      mainCtx.sendWorkbench('task:snapshot', { epoch: mainCtx.remoteExecution.status().epoch });
      mainCtx.workbenchScreenList().then(list => mainCtx.sendWorkbench('screen:update', { screens: list })).catch(() => {});
    };
  handle('node-route:action',cloudHandle(async request=>{
      if(request?.action==='enrollFile'){
        const window=mainCtx.win;
        if(!window||window.isDestroyed())throw Object.assign(new Error('Owner window unavailable'),{code:'OWNER_WINDOW_CHANGED'});
        const chosen=await mainCtx.dialog.showOpenDialog(window,{title:mainCtx.uiText('登记安全节点连接','Enroll secure node connection'),properties:['openFile'],filters:[{name:'Bot Studio node identity',extensions:['json']}]});
        mainCtx.assertExecutionOpen();
        if(mainCtx.win!==window||window.isDestroyed())throw Object.assign(new Error('Owner window changed'),{code:'OWNER_WINDOW_CHANGED'});
        if(chosen.canceled||chosen.filePaths.length!==1)return{ok:false,code:'OWNER_CANCELED'};
        const binding=JSON.parse(require('../node-route-manager').readOwnedFile(chosen.filePaths[0]).toString('utf8'));
        request={action:'enroll',input:binding,nodeId:binding.nodeConfigId};
      }
      if(!request||!['state','enroll','connect','disconnect','remove'].includes(request.action))throw Object.assign(new Error('Invalid route action'),{code:'ROUTE_INVALID'});
      if(request.action==='state')return mainCtx.nodeRoutes().state();
      const selected=mainCtx.config.nodeConfig(null,request.nodeId||request.input?.nodeConfigId);
      const hostId=selected.hostId||mainCtx.remoteExecution.status().nodes.find(n=>n.id===selected.id)?.hostId||'';
      const affected=mainCtx.currentState.bots.filter(bot=>bot.executionLocation==='node'&&mainCtx.remoteExecution.resolvedBotHost(bot.id)===hostId).map(bot=>bot.id);
      const check=await hostChange(affected);check();
      // Drain the old remote session while its lease is valid. Replacing only the
      // transport would leave RemotePool pointing at a fenced NodeClient.
      await mainCtx.remoteExecution.disconnect(selected.id);
      const result=await mainCtx.nodeRoutes().action(request,selected);
      if(request.action==='connect'&&result.ok)await mainCtx.remoteExecution.connect(selected.id);
      publishHostChange();return result;
    }));
  handle('node:set', cloudHandle(async patch => {
      const selected = mainCtx.config.nodeView(patch.id);
      const affected = mainCtx.currentState.bots.filter(bot => bot.executionLocation === 'node' &&
        mainCtx.remoteExecution.resolvedBotHost(bot.id) === (selected.hostId || mainCtx.remoteExecution.status().nodes.find(n=>n.id===selected.id)?.hostId || '')).map(bot => bot.id);
      const check = await hostChange(affected); check();
      const allowed = Object.fromEntries(['id','url','token','clearToken','vaultDir','device'].filter(key => Object.hasOwn(patch,key)).map(key => [key,patch[key]]));
      const result = mainCtx.config.setNode(allowed);
      if (result.ok !== false) { if(result.nodeId || selected.id){await mainCtx.remoteExecution.disconnect(result.nodeId || selected.id);if (typeof mainCtx.nodeRouteManager !== 'undefined') await mainCtx.nodeRouteManager?.disconnect(result.nodeId || selected.id);} publishHostChange(); }
      return result;
    }));
  handle('node:default', cloudHandle(async req => {
      const affected = mainCtx.currentState.bots.filter(bot => bot.executionLocation === 'node' && !bot.nodeHostId).map(bot => bot.id);
      const check = await hostChange(affected); check();
      const result = mainCtx.config.setDefaultNode(req.nodeId);
      if (result.ok !== false) publishHostChange();
      return result;
    }));
  handle('node:bind-bot', cloudHandle(async req => {
      const original = mainCtx.botById(req.botId);
      if (!original || (original.settingsRevision || 0) !== req.expectedRevision) throw Object.assign(new Error('Bot 配置已变化，请重新读取'), { code: 'CLOUD_BINDING_CHANGED' });
      const local = req.executionLocation === 'local';
      if ((req.executionLocation !== undefined && !local) || (local ? req.hostId !== undefined : typeof req.hostId !== 'string')) throw Object.assign(new Error('请选择本机、默认主机或指定主机'), { code: 'INVALID_HOST' });
      if (!local) mainCtx.cloudHostBindings.assertCloudExecutor(original);
      const check = await hostChange([req.botId]); check();
      const next = local ? mainCtx.cloudHostBindings.localState(mainCtx.currentState, req.botId) : mainCtx.cloudHostBindings.boundState(mainCtx.currentState, req.botId, req.hostId, mainCtx.remoteExecution);
      const result = mainCtx.applyImportedState(next, { allowLocationChange: true });
      if (result.ok !== false) publishHostChange();
      return { ...result, ...(result.ok !== false ? { state: mainCtx.currentState } : {}) };
    }));
  handle('node:execution-connect', cloudHandle(async req => {
      const result = await mainCtx.remoteExecution.connect(req.nodeId);
      const selected = result.selectedStatus, saved = mainCtx.config.nodeView(selected.nodeId);
      if (!saved.hostId) {
        const pinned = mainCtx.config.upsertNode({ id: saved.id, hostId: selected.host.id, name: selected.host.name || saved.name });
        if (pinned.ok === false) { await mainCtx.remoteExecution.disconnect(saved.id); return pinned; }
      }
      return { ...mainCtx.remoteExecution.status(), selectedNodeId: selected.nodeId };
    }));
  handle('node:execution-status', () => mainCtx.remoteExecution.status());
  handle('node:execution-disconnect', cloudHandle(req => mainCtx.remoteExecution.disconnect(req.nodeId)));
  handle('node:test', async (_e, req) => {
      const r = req || {};
      const client = mainCtx.nodeClient({ url: r.url, token: r.token }, r.nodeId);
      const ping = await client.ping();
      if (!ping.ok) return ping;
      const health = await client.health();
      if (!health.ok) return health;
      const ts = mainCtx.tailscale.detect();
      return {
        ok: true,
        name: health.name || ping.name,
        version: ping.version,
        appVersion: health.appVersion || ping.appVersion || null,
        bots: health.bots || 0,
        channels: health.channels || [],
        vault: health.vault || null,
        keys: health.keys || null,
        tailscale: ts.running ? mainCtx.tailscale.suggestedUrl(ts, 4718) : ''
      };
    });
  handle('node:push-fleet', async (_e, req) => {
      const client = mainCtx.nodeClient(undefined, req?.nodeId);
      const r = await client.importFleet(mainCtx.fleetBundle('config'), 'merge');
      if (!r.ok) return r;
      return { ok: true, report: r.report };
    });
  handle('node:pull-fleet', async (_e, req) => {
      const client = mainCtx.nodeClient(undefined, req?.nodeId);
      const got = await client.exportFleet('config');
      if (!got.ok) return got;
      const result = mainCtx.fleetLib.importBundle(got.bundle, mainCtx.currentState, { strategy: 'merge' });
      if (!result.ok) return { ok: false, message: result.message };
      const applied = mainCtx.applyImportedState(result.state);
      if (!applied.ok) return applied;
      return { ok: true, report: result.report, state: result.state };
    });
  handle('meta-profile:export', () => {
      try {
        mainCtx.assertDshProfilesExportable(mainCtx.app.getPath('userData'), mainCtx.currentState.bots.map(bot => bot.id));
        const effective = mainCtx.config.effective();
        const profile = mainCtx.metaProfile.exportProfile(mainCtx.currentState, mainCtx.config.data, { appVersion: mainCtx.app.getVersion(),
          device: mainCtx.deviceName(), platform: process.platform, arch: process.arch,
          defaultHarness: mainCtx.agentDriver.describeAgentDriver().id,
          defaultProvider: { baseUrl: effective.baseUrl, model: mainCtx.config.view().model } });
        const dir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'exports');
        mainCtx.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (mainCtx.fs.lstatSync(dir).isSymbolicLink()) throw new Error('导出目录不可为符号链接。');
        const file = mainCtx.path.join(dir, 'Bot-Studio-Meta-Profile-' + Date.now() + '-' + mainCtx.crypto.randomBytes(3).toString('hex') + '.json');
        mainCtx.fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        if (!process.env.GROKBOT_SMOKE) mainCtx.shell.showItemInFolder(file);
        return { ok: true, path: file, bots: profile.bots.length, profiles: profile.profiles.length };
      } catch (error) {
        if (error.code === 'ORG_META_PROFILE_UNSUPPORTED') return { ok: false, code: error.code, message: error.message };
        if (error.code === 'DSH_META_PROFILE_UNSUPPORTED') return { ok: false, message: '当前配置迁移无法完整携带自定义 DSH 设置，或无法安全核对现有环境。未生成配置包，请保留原有 DSH 环境。' };
        if (error.code === 'DSH_META_PROFILE_UNSAFE') return { ok: false, message: '无法安全核对 Bot 的 DSH 配置，未生成配置包。请检查运行环境后重试。' };
        return { ok: false, message: '导出失败，请检查 Bot 配置和导出目录。' };
      }
    });
  handle('meta-profile:import', (_e, req) => mainCtx.importMetaProfile(req));
  handle('profile-package:action', (_e, action, req) => mainCtx.profilePackageAction(action, req));
  handle('profile-share:action', (event, action, req) => {
      if (!event.senderFrame || event.senderFrame !== mainCtx.win?.webContents.mainFrame) return { ok: false, code: 'PROFILE_SHARE_DENIED' };
      return mainCtx.profileShareAction(action, req);
    });
  handle('transcript-share:action', (event, action, req) => {
      if (!event.senderFrame || event.senderFrame !== mainCtx.win?.webContents.mainFrame) return { ok: false, code: 'TRANSCRIPT_SHARE_SCOPE' };
      return mainCtx.transcriptShareAction(action, req);
    });
  handle('guest-room:action', (event, action, req) => {
      if (!event.senderFrame || event.senderFrame !== mainCtx.win?.webContents.mainFrame) return { ok: false, code: 'ROOM_INPUT_INVALID' };
      return mainCtx.guestRoomAction(action, req);
    });
  handle('studio-vaults:list', () => mainCtx.getStudioVaults().list());
  handle('studio-vaults:create-empty', async (event, input) => {
      if (!event.senderFrame || event.senderFrame !== mainCtx.win?.webContents.mainFrame ||
          !input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'name')) {
        return { ok: false, code: 'STUDIO_VAULT_INPUT' };
      }
      try {
        mainCtx.assertExecutionOpen();
        return { ok: true, ...await mainCtx.getStudioVaults().createEmpty(input.name) };
      } catch (error) {
        return { ok: false, code: error.code, message: mainCtx.uiText('无法新建资料库。请核对名称和存储位置后重试。', 'Could not create the Vault. Check its name and storage location, then try again.') };
      }
    });
  handle('studio-vaults:open', async (_e, req) => {
      try { return await mainCtx.getStudioVaults().open(req?.vaultId); }
      catch (error) {
        return { ok: false, code: error.code, message: mainCtx.uiText('资料库暂时无法打开。请刷新列表后重试。', 'Could not open the Vault. Refresh the list and try again.') };
      }
    });
  let agentMemoryMigrator = null;
  const memoryMigrator = () => agentMemoryMigrator ||
      (agentMemoryMigrator = mainCtx.agentMemoryMigration.createMigrator());
  const memoryProviders = () => {
      const profiles = Array.isArray(mainCtx.config.data.profiles) ? mainCtx.config.data.profiles : [];
      return profiles.filter(profile => profile && typeof profile.id === 'string')
        .map(profile => ({ id: profile.id, name: profile.name || profile.model || profile.id, model: profile.model || '' }));
    };
  handle('memory-migration:sources', () => {
      try {
        const scanned = memoryMigrator().sources();
        return { ok: true, activeProfileId: mainCtx.config.data.activeProfileId || '',
          providers: memoryProviders(), sources: scanned.sources, warnings: scanned.warnings, magpie: scanned.magpie };
      } catch (error) {
        return { ok: false, code: error.code || 'MEMORY_SOURCES_FAILED', message: '无法扫描本机会话来源。' };
      }
    });
  handle('memory-migration:sessions', (_event, request) => {
      try {
        const sourceId = typeof request?.sourceId === 'string' ? request.sourceId.slice(0, 200) : '';
        if (!sourceId) return { ok: false, message: '请选择会话来源。' };
        const result = memoryMigrator().sessions(sourceId);
        return { ok: true, source: result.source, sessions: result.sessions, warnings: result.warnings };
      } catch (error) {
        return { ok: false, code: error.code || 'MEMORY_SESSIONS_FAILED', message: '无法读取这个来源的会话。' };
      }
    });
  handle('memory-migration:preview', (_event, request) => {
      try {
        const sourceId = typeof request?.sourceId === 'string' ? request.sourceId.slice(0, 200) : '';
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.slice(0, 300) : '';
        if (!sourceId || !sessionId) return { ok: false, message: '请选择要预览的会话。' };
        return { ok: true, ...memoryMigrator().preview(sourceId, sessionId) };
      } catch (error) {
        return { ok: false, code: error.code || 'MEMORY_PREVIEW_FAILED', message: '无法预览这个会话。' };
      }
    });
  handle('memory-migration:apply', async (_event, request) => {
      const createdBotIds = [];
      try {
        mainCtx.assertExecutionOpen();
        const sourceId = typeof request?.sourceId === 'string' ? request.sourceId.slice(0, 200) : '';
        const sessionIds = Array.from(new Set(Array.isArray(request?.sessionIds)
          ? request.sessionIds.filter(id => typeof id === 'string' && id.length <= 300) : []));
        if (!sourceId || !sessionIds.length) return { ok: false, message: '请选择 1–20 个会话。' };
        if (sessionIds.length > 20) return { ok: false, message: '一次最多导入 20 个会话，请减少选择。' };
        const mode = request?.target?.mode === 'existing' ? 'existing' : 'new';
        const targetBotId = mode === 'existing' && typeof request.target.botId === 'string' ? request.target.botId : '';
        const targetBot = mode === 'existing' ? mainCtx.currentState.bots.find(bot => bot.id === targetBotId) : null;
        if (mode === 'existing' && !targetBot) return { ok: false, message: '目标 Bot 不存在。' };
        const providerId = typeof request?.providerId === 'string' && request.providerId
          ? request.providerId.slice(0, 120) : (mainCtx.config.data.activeProfileId || '');
        const model = String(request?.model || mainCtx.config.effective(providerId || undefined)?.model || '').slice(0, 120);
        if (!model) return { ok: false, message: '当前没有可用的模型配置，请先到“模型接入”完成设置。' };
        if (mode === 'new' && mainCtx.currentState.bots.length + sessionIds.length > 500) {
          return { ok: false, message: 'Bot 数量将超过上限。' };
        }
        const migrator = memoryMigrator();
        const plans = [];
        for (const sessionId of sessionIds) {
          let result;
          try { result = migrator.read(sourceId, sessionId); }
          catch (error) { return { ok: false, message: `会话读取失败：${error.message}` }; }
          const converted = migrator.convert({ sourceId, sessionId, messages: result.messages });
          if (!converted.messages.length) continue;
          plans.push({ sessionId, title: mainCtx.agentMemoryMigration.redactSecrets(result.session.title || '迁移会话').text,
            messages: converted.messages, redactions: converted.redactions });
        }
        if (!plans.length) return { ok: false, message: '所选会话没有可导入的文本消息。' };
        const cleanName = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '迁移会话';
        const uniqueName = base => {
          const used = new Set(mainCtx.currentState.bots.map(bot => bot.name));
          if (!used.has(base)) return base;
          for (let index = 2; index < 100; index += 1) {
            const candidate = `${base.slice(0, 36)} (${index})`;
            if (!used.has(candidate)) return candidate;
          }
          return `${base.slice(0, 31)} ${mainCtx.crypto.randomBytes(2).toString('hex')}`;
        };
        const report = { ok: true, providerId, model, created: [], reused: [], merged: null, redactions: 0 };
        if (mode === 'new') {
          const created = [];
          const reused = [];
          for (const plan of plans) {
            const existing = mainCtx.currentState.bots.find(bot => (bot.messages || []).some(message =>
              message && message.importedFrom && message.importedFrom.sourceId === sourceId &&
              message.importedFrom.sessionId === plan.sessionId));
            if (existing) {
              reused.push({ botId: existing.id, name: existing.name, plan });
              continue;
            }
            const name = uniqueName(cleanName(plan.title));
            const result = await mainCtx.botCreation.create({
              name, executorId: 'dsh', model, persona: '',
              requestId: 'mem_' + mainCtx.crypto.createHash('sha256').update(sourceId + '|' + plan.sessionId).digest('hex').slice(0, 32)
            });
            if (!result || result.ok === false) throw new Error(result?.message || '创建 Bot 失败');
            if (!result.reused) createdBotIds.push(result.botId);
            created.push({ botId: result.botId, name, plan });
          }
          const next = structuredClone(mainCtx.currentState);
          for (const row of created) {
            const bot = next.bots.find(item => item.id === row.botId);
            if (!bot) throw new Error('创建回执丢失');
            bot.providerId = providerId;
            bot.model = model;
            const merged = mainCtx.agentMemoryMigration.mergeMessages(bot.messages, row.plan.messages);
            bot.messages = merged.messages;
            bot.summary = null;
            report.redactions += row.plan.redactions;
            report.created.push({ botId: bot.id, name: bot.name, messages: merged.added, skipped: merged.skipped });
          }
          for (const row of reused) {
            const bot = next.bots.find(item => item.id === row.botId);
            if (!bot) throw new Error('迁移目标丢失');
            bot.providerId = providerId;
            bot.model = model;
            const merged = mainCtx.agentMemoryMigration.mergeMessages(bot.messages, row.plan.messages);
            bot.messages = merged.messages;
            bot.summary = null;
            report.redactions += row.plan.redactions;
            report.reused.push({ botId: bot.id, name: bot.name, messages: merged.added, skipped: merged.skipped });
          }
          const applied = mainCtx.applyImportedState(next);
          if (!applied.ok) {
            throw Object.assign(new Error(applied.message || '导入状态保存失败。'),
              { code: applied.code || 'MEMORY_IMPORT_FAILED' });
          }
        } else {
          const next = structuredClone(mainCtx.currentState);
          const bot = next.bots.find(item => item.id === targetBotId);
          let added = 0;
          let skipped = 0;
          for (const plan of plans) {
            const result = mainCtx.agentMemoryMigration.mergeMessages(bot.messages, plan.messages);
            bot.messages = result.messages;
            added += result.added;
            skipped += result.skipped;
            report.redactions += plan.redactions;
          }
          report.merged = { botId: bot.id, botName: bot.name, added, skipped };
          const applied = mainCtx.applyImportedState(next);
          if (!applied.ok) {
            throw Object.assign(new Error(applied.message || '导入状态保存失败。'),
              { code: applied.code || 'MEMORY_IMPORT_FAILED' });
          }
        }
        try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
        createdBotIds.length = 0;
        return report;
      } catch (error) {
        let rollbackFailed = false;
        if (createdBotIds.length) {
          const next = structuredClone(mainCtx.currentState);
          next.bots = next.bots.filter(bot => !createdBotIds.includes(bot.id));
          if (!next.bots.some(bot => bot.id === next.activeId)) next.activeId = next.bots[0]?.id || null;
          const rolledBack = mainCtx.applyImportedState(next);
          rollbackFailed = !rolledBack.ok;
          if (!rollbackFailed) {
            try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
          }
        }
        return { ok: false, code: error.code || 'MEMORY_IMPORT_FAILED',
          message: rollbackFailed ? '导入失败，且回滚未完成；请检查 Bot 列表。'
            : /^BOT_|^MEMORY_/.test(error.code || '') ? error.message : '导入失败，未写入任何会话。' };
      }
    });
  handle('workspace-plan:action', async (_event, action, input) => {
      try {
        const { importer, reset } = mainCtx.workspacePlans();
        if (action === 'list') return { ...importer.list(), pendingReset: reset.pending(), lastResult: reset.lastResult() };
        if (action === 'inspect') return await importer.inspect(input);
        if (action === 'update-benchmark') return importer.updateBenchmark(input);
        if (action === 'apply') {
          const result = await importer.apply(input); mainCtx.sendWorkbench('org-workspaces:changed', {}); return result;
        }
        if (action === 'reset-preview') return reset.preview(input);
        if (action === 'reset') {
          const summary = reset.confirmationDetails(input?.resetToken);
          const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, { type: 'warning', title: '重置导入空间',
            message: '确认重置“' + summary.name + '”？',
            detail: 'Bot Studio 将重启。完整备份校验成功后，才会移除此空间和本次新增的 ' + summary.botCount + ' 个 BOT。\n' +
              summary.messageCount + ' 条消息、' + summary.taskCount + ' 条执行记录、' + summary.unifiedTaskCount + ' 项空间任务和 ' + summary.memoryCount + ' 条记忆会保留在备份中。\n' +
              '原有空间、Codex / DSH / Pi 账户配置和工作文件保留。重新初始化需再次确认。\n备份位置：' + summary.backupRoot,
            buttons: ['取消', '确认重置这个空间'], defaultId: 0, cancelId: 0, noLink: true });
          mainCtx.assertExecutionOpen();
          if (answer.response !== 1) return { ok: false, canceled: true };
          const result = reset.schedule(input);
          // Close admission immediately; normal shutdown drains accepted writes.
          // The destructive commit happens only under the next startup fence.
          mainCtx.executionClosing = true;
          setTimeout(() => { mainCtx.app.relaunch(); mainCtx.app.quit(); }, 150);
          return result;
        }
        throw Object.assign(new Error('不支持的空间方案操作。'), { code: 'WORKSPACE_PLAN_INVALID' });
      } catch (error) {
        if (error.code === 'META_PROFILE_RECOVERY_REQUIRED' || mainCtx.fs.existsSync(mainCtx.path.join(mainCtx.app.getPath('userData'), '.meta-profile-transaction.json'))) await mainCtx.blockProfileWrites();
        return { ok: false, code: error.code || 'WORKSPACE_PLAN_FAILED', message: error.message };
      }
    });
  handle('fleet:export', (_e, opts) => {
      const mode = (opts && opts.mode) === 'full' ? 'full' : 'config';
      const bundle = mainCtx.fleetBundle(mode);
      const dir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'exports');
      const file = mainCtx.path.join(dir, 'openbot-fleet-' + mainCtx.stampName() + '.json');
      try {
        mainCtx.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        mainCtx.fs.writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 });
      } catch (e) {
        return { ok: false, message: '导出失败：' + e.message };
      }
      if (!process.env.GROKBOT_SMOKE) mainCtx.shell.showItemInFolder(file);
      return { ok: true, path: file, bots: bundle.bots.length, mode };
    });
  handle('fleet:import', async (_e, req) => {
      const r = req || {};
      let bundle = r.json || null;
      if (!bundle) {
        let file = r.path || '';
        if (!file) {
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
            title: mainCtx.uiText('导入 Bot Studio 配置包', 'Import Bot Studio Profile'),
            properties: ['openFile'],
            filters: [{ name: mainCtx.uiText('Bot Studio 配置包', 'Bot Studio Profile'), extensions: ['json'] }]
          });
          if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
          file = picked.filePaths[0];
        }
        try { bundle = JSON.parse(mainCtx.fs.readFileSync(file, 'utf8')); } catch (e) {
          return { ok: false, message: '读不到配置包：' + e.message };
        }
      }
      const result = mainCtx.fleetLib.importBundle(bundle, mainCtx.currentState, { strategy: r.strategy });
      if (!result.ok) return { ok: false, message: result.message };
      const applied = mainCtx.applyImportedState(result.state);
      if (!applied.ok) return applied;
      return { ok: true, report: result.report, state: result.state };
    });
  handle('market:open', () => mainCtx.openFleetMarket());
  mainCtx.registerMarketSourceIpc({ handle, assertOpen: mainCtx.assertExecutionOpen, market: mainCtx.marketSources });
  handle('game-room-recording:request', async (_event,input) => {
      try {
        mainCtx.assertExecutionOpen();
        // The global status bar can subscribe before the first Bot exists. An
        // unscoped read has no reason to initialize the organization/game stores.
        if (!mainCtx.gameRoomRecordingHost && (input === undefined ||
            (input && (input.action === undefined || input.action === 'status') && !input.hallId && !input.botId))) {
          const { globalRoomRecordingStatus } = require('../game-room-recording-host');
          return globalRoomRecordingStatus(mainCtx.capturePlugins().status(), mainCtx.recordingBackendStatus(), mainCtx.appRecording?.active);
        }
        return await (await mainCtx.getGameRoomRecordingHost()).request(input);
      }
      catch(error) { return {ok:false,code:error.code||'ROOM_CAPTURE_FAILED',message:error.message,active:error.active}; }
    });
  for (const [channel, method] of Object.entries({
      'game-space:state': 'state', 'game-space:command': 'command', 'game-space:replay': 'replay', 'game-space:benchmark':'benchmark'
    })) handle(channel, async (_event, input) => {
      try {
        const service = await mainCtx.getGameSpaceService();
        mainCtx.assertExecutionOpen();
        return await service[method](input);
      } catch (error) { return { ok: false, code: error.code || 'GAME_FAILED', message: error.message }; }
    });
  const ownsPluginMarketWindow = event => mainCtx.win && !mainCtx.win.isDestroyed() && event.sender === mainCtx.win.webContents &&
      event.senderFrame === mainCtx.win.webContents.mainFrame;
  async function choosePluginMarketFile(event, kind) {
      if (!ownsPluginMarketWindow(event)) throw new Error('拒绝非工作台窗口的请求');
      const filter = kind === 'game'
        ? { name: mainCtx.uiText('游戏发行包', 'Game release package'), extensions: ['tgz'] }
        : { name: mainCtx.uiText('头像材质发行包', 'Avatar material release package'), extensions: ['gz'] };
      const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { properties: ['openFile'], filters: [filter] });
      mainCtx.assertExecutionOpen();
      if (!ownsPluginMarketWindow(event)) return null;
      return picked.canceled ? null : picked.filePaths[0];
    }
  mainCtx.registerGameMarketIpc({
      handle, assertOpen: mainCtx.assertExecutionOpen, market: mainCtx.gameMarket, chooseFile: choosePluginMarketFile,
    });
  mainCtx.registerSkinMaterialsIpc({
      handle, ipcMain, assertOpen: mainCtx.assertExecutionOpen, materials: mainCtx.skinMaterialPacks,
      ownsRead: event => ownsPluginMarketWindow(event) || mainCtx.desktopCompanion?.slotForSender(event),
      chooseFile: choosePluginMarketFile,
      publish: packs => {
        mainCtx.sendWorkbench('skin-materials:changed', packs);
        for (const pet of mainCtx.desktopCompanion?.petWindows.values() || []) {
          if (!pet.isDestroyed() && !pet.webContents.isDestroyed()) pet.webContents.send('skin-materials:changed', packs);
        }
      },
    });
  handle('supervision-permission:get',(_e,req)=>{try{mainCtx.assertExecutionOpen();return{ok:true,data:mainCtx.supervisionAuthority.get(req)};}catch(e){return{ok:false,code:e.code||'SUPERVISION_PERMISSION_INVALID',message:e.message};}});
  handle('supervision-permission:set',(_e,req)=>{try{mainCtx.assertExecutionOpen();return{ok:true,data:mainCtx.supervisionAuthority.set(req)};}catch(e){return{ok:false,code:e.code||'SUPERVISION_PERMISSION_INVALID',message:e.message};}});
  handle('supervision:list', () => {
      try { return { ok: true, data: mainCtx.supervisionView() }; }
      catch (error) { return { ok: false, code: error.code || 'SUPERVISION_ERROR', message: error.message }; }
    });
  handle('supervision:stop', (_e, req) => {
      try {
        mainCtx.assertExecutionOpen();
        const mission = mainCtx.supervisor?.stopAsUser(req && req.missionId);
        return { ok: true, data: mission?.team ? { id:mission.id, status:mission.status } : mission || null };
      } catch (error) { return { ok: false, code: error.code || 'SUPERVISION_ERROR', message: error.message }; }
    });
  handle('vault:info', () => {
      const v = mainCtx.getVault();
      let files = [];
      let warning = '';
      try { files = v.list(); } catch (e) { warning = e.message; }
      return { ok: true, dir: v.dir, device: mainCtx.deviceName(), files, warning };
    });
  const vaultErrorReply = (error, fallback = '共享仓库操作失败，请重试。') => {
      const code = typeof error?.code === 'string' && error.code ? error.code : 'VAULT_ERROR';
      const raw = typeof error?.message === 'string' ? error.message.trim() : '';
      const safeDomain = raw && !/[\/\\]/.test(raw) && !/^(ENOENT|EACCES|EPERM|ENOSPC|EISDIR|ENOTDIR)\b/.test(raw)
        && !/Error invoking remote method/i.test(raw) && /^[\u4e00-\u9fff]/.test(raw);
      return { ok: false, code, message: safeDomain ? raw : fallback };
    };
  handle('vault:list', () => {
      try { return { ok: true, files: mainCtx.getVault().list() }; }
      catch (error) { return vaultErrorReply(error, '无法读取共享仓库文件列表，请重试。'); }
    });
  handle('vault:write', (_e, req) => {
      try {
        mainCtx.assertExecutionOpen();
        const r = req || {};
        return mainCtx.getVault().write(r.name, r.content, { device: mainCtx.deviceName() });
      } catch (error) {
        return vaultErrorReply(error, '写入共享仓库失败，请重试。');
      }
    });
  handle('vault:read', (_e, name) => {
      try {
        const file = mainCtx.getVault().read(name);
        return file ? { ok: true, ...file } : { ok: false, code: 'VAULT_NOT_FOUND', message: '共享仓库里没有这个文件' };
      } catch (error) {
        return vaultErrorReply(error, '读取共享仓库文件失败，请重试。');
      }
    });
  handle('vault:remove', (_e, name) => {
      try {
        mainCtx.assertExecutionOpen();
        return mainCtx.getVault().remove(name);
      } catch (error) {
        return vaultErrorReply(error, '移出共享仓库文件失败，请重试。');
      }
    });
  handle('vault:pick', async () => {
      try {
        mainCtx.assertExecutionOpen();
        const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
          title: mainCtx.uiText('选择共享仓库目录（网盘同步目录 / NAS 挂载点）', 'Choose a Shared Folder (Sync Folder or NAS Mount)'),
          properties: ['openDirectory', 'createDirectory']
        });
        if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
        mainCtx.assertExecutionOpen();
        const dir = picked.filePaths[0];
        const saved = mainCtx.config.setNode({ vaultDir: dir });
        if (saved.ok === false) return saved;
        mainCtx.vaultCache = null;
        return { ok: true, dir, files: mainCtx.getVault().list() };
      } catch (error) {
        return vaultErrorReply(error, '设置共享仓库目录失败，请重试。');
      }
    });
  handle('vault:add-bot-file', (_e, req) => {
      try {
        mainCtx.assertExecutionOpen();
        const r = req || {};
        const bot = (mainCtx.currentState.bots || []).find((b) => b && b.id === r.botId);
        const file = bot && (bot.files || []).find((f) => f && f.id === r.fileId);
        if (!file) return { ok: false, code: 'VAULT_FILE_NOT_FOUND', message: '找不到这个文件' };
        return mainCtx.getVault().write(file.name, file.content || '', { device: mainCtx.deviceName() });
      } catch (error) {
        return vaultErrorReply(error, '加入共享仓库失败，请重试。');
      }
    });
  handle('vault:push', async (_e, name) => {
      try {
        mainCtx.assertExecutionOpen();
        const file = mainCtx.getVault().read(name);
        if (!file) return { ok: false, code: 'VAULT_NOT_FOUND', message: '共享仓库里没有这个文件' };
        return await mainCtx.nodeClient().vaultWrite(file.name, file.content);
      } catch (error) {
        return vaultErrorReply(error, '上传共享文件到节点失败，请检查节点配置后重试。');
      }
    });
  handle('vault:pull', async (_e, name) => {
      try {
        mainCtx.assertExecutionOpen();
        const remote = await mainCtx.nodeClient().vaultRead(name);
        if (!remote || !remote.ok) return remote || { ok: false, code: 'VAULT_PULL_FAILED', message: '从节点读取共享文件失败。' };
        mainCtx.assertExecutionOpen();
        return mainCtx.getVault().write(remote.name, remote.content, { device: mainCtx.deviceName() });
      } catch (error) {
        return vaultErrorReply(error, '从节点同步共享文件失败，请重试。');
      }
    });
  handle('node:vault-list', async () => {
      try { return await mainCtx.nodeClient().vaultList(); }
      catch (error) { return vaultErrorReply(error, '读取节点共享仓库失败，请检查节点配置后重试。'); }
    });
  handle('tailscale:status', () => {
      const info = mainCtx.tailscale.detect();
      return { ok: true, ...info, suggested: mainCtx.tailscale.suggestedUrl(info, 4718) };
    });
  handle('channel:status', () => mainCtx.hub.list());
  handle('channel:chats', (_e, botId) => mainCtx.hub.chats(botId, 10));
  handle('channel:access', (_e, botId) => mainCtx.hub.access(String(botId || '')));
  handle('channel:set-access', (_e, req) => {
      if (!req || !mainCtx.currentState.bots.some((b) => b.id === req.botId)) return { ok: false, message: '找不到这个机器人' };
      return mainCtx.hub.setAccess(req.botId, req.allowedChatIds);
    });
  handle('channel:bind', async (_e, req) => {
      const r = req || {};
      const botId = String(r.botId || '');
      if (!mainCtx.validBotId(botId) || !mainCtx.currentState.bots.some((b) => b.id === botId)) return { ok: false, message: '找不到这个机器人' };
      return mainCtx.hub.bind(botId, r.token, { signal: mainCtx.settingsCommitContext.current()?.signal, beforeCommit: () => mainCtx.settingsCommitContext.assertCurrent() });
    });
  handle('channel:unbind', (_e, botId) => mainCtx.hub.unbind(String(botId || '')));
  handle('channel:probe', async (_e, token) => {
      try {
        const info = await require('../telegram').getMe(String(token || ''), {
          apiBase: mainCtx.config.effective().telegramApiBase
        });
        return { ok: true, username: info.username, botName: info.firstName };
      } catch (e) {
        return { ok: false, message: e.message };
      }
    });
  handle('primary:set', (_e, id) => {
      mainCtx.assertOrgWorkspaceCompatibility(mainCtx.app.getPath('userData'), { ...mainCtx.currentState, primaryBotId: String(id || '') });
      mainCtx.toolHistory.record({ botId: String(id || ''), type: 'primary-set', decision: mainCtx.settingsCommitContext.current() ? 'agent-authorized' : 'human' });
      if (mainCtx.settingsCommitContext.current()) {
        if (!mainCtx.botById(id)) throw new Error('找不到这个Bot');
        mainCtx.settingsCommitContext.assertCurrent();
        return mainCtx.commitAgentSettingsState({ ...mainCtx.currentState, primaryBotId: id }, mainCtx.settingsCommitContext.current());
      }
      return mainCtx.desktopTools.setPrimary(String(id || ''));
    });
  handle('tool:permissions', () => {
      const catalog = mainCtx.toolLib.toolPermissionCatalog();
      return {
        ok: true,
        alwaysAsk: catalog.alwaysAsk,
        delegated: catalog.delegated,
        autoRun: catalog.autoRun,
        counts: {
          alwaysAsk: catalog.alwaysAsk.length,
          delegated: catalog.delegated.length,
          autoRun: catalog.autoRun.length
        },
        scope: 'builtin-local'
      };
    });
  handle('tool:audit', (_e, req) => mainCtx.isNodeBot(req?.botId) ? mainCtx.remoteExecution.audit(req.botId) : ({ ...mainCtx.toolHistory.list(req || {}), actionTasks: mainCtx.actionLedger.list(req || {}) }));
  handle('tool:review-with-harvis', (_e, request) => mainCtx.requestHarvisObservationReview(request?.id));
  handle('tool:observation-mode', async (_e, request) => {
      try {
        mainCtx.settingsCommitContext.assertCurrent();
        if (!mainCtx.validBotId(request?.botId) || !mainCtx.botById(request.botId) || mainCtx.currentState.botMode === 'space')
          return { ok: false, code: 'WORKSTATION_MODE_UNAVAILABLE' };
        const owner = mainCtx.botById(request.botId);
        const previous = mainCtx.observationStore().current(request.botId);
        if (!request.mode) return { ok: true, botId: owner.id, grant: mainCtx.observationGrantView(owner, previous) };
        if (request.mode === mainCtx.approvalModes.ASK) {
          const grant = mainCtx.observationStore().set(mainCtx.approvalModes.ASK, { botId: owner.id }, null, request.expectedGrantId);
          if (previous) mainCtx.cancelStandingHarvisReview(owner.id, previous.id);
          return { ok: true, botId: owner.id, grant: mainCtx.publishObservationGrant(owner, grant) };
        }
        if (![mainCtx.approvalModes.HARVIS, mainCtx.approvalModes.AUTONOMOUS].includes(request.mode) || !mainCtx.win || mainCtx.win.isDestroyed())
          return { ok: false, code: 'WORKSTATION_MODE_UNAVAILABLE' };
        const start = mainCtx.currentRemoteObservation(request.approvalId);
        const delegated = request.mode === mainCtx.approvalModes.HARVIS;
        const reviewer = delegated ? mainCtx.currentHarvisReviewer() : mainCtx.primaryIdentity(mainCtx.currentState).primaryBot;
        if (!start || start.description.botId !== owner.id || !reviewer || reviewer.id === owner.id)
          return { ok: false, code: 'WORKSTATION_MODE_UNAVAILABLE' };
        const { application, window, hostId } = start.description;
        const confirm = await mainCtx.dialog.showMessageBox(mainCtx.win, {
          type: 'question', title: mainCtx.uiText('授权工作站观察', 'Authorize workstation observations'),
          message: request.mode === mainCtx.approvalModes.HARVIS
            ? mainCtx.uiText('未来 30 分钟由 HarvisBrain 审核这个窗口的只读观察？', 'Let HarvisBrain review read-only observations of this window for 30 minutes?')
            : mainCtx.uiText('未来 30 分钟允许此 Bot 自主观察这个窗口？', 'Let this Bot observe this window without asking for 30 minutes?'),
          detail: owner.name + '\n' + application + ' — ' + window + '\n' + hostId + '\n' +
            (delegated ? mainCtx.uiText('审核模型：', 'Reviewer model: ') + reviewer.api.model + '\n' : '') +
            mainCtx.uiText('只适用于同一个 Bot、工作站和窗口；点击和输入仍需要原审批。你可在工作台撤销。', 'Only this Bot, workstation, and window. Clicks and typing still need approval. Revoke in the workbench.'),
          buttons: [mainCtx.uiText('取消','Cancel'), mainCtx.uiText('授权','Authorize')], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (confirm.response !== 1) return { ok: true, canceled: true, botId: owner.id, grant: mainCtx.observationGrantView(owner, previous) };
        mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
        const latest = mainCtx.currentRemoteObservation(request.approvalId);
        if (mainCtx.botById(owner.id)?.createdAt !== owner.createdAt || !latest ||
            JSON.stringify(latest.scope) !== JSON.stringify(start.scope) || mainCtx.currentState.botMode === 'space' ||
            (delegated ? !mainCtx.reviewStillUses(reviewer) : mainCtx.primaryIdentity(mainCtx.currentState).primaryBotId !== reviewer.id))
          return { ok: false, code: 'WORKSTATION_MODE_TARGET_CHANGED' };
        const grant = mainCtx.observationStore().set(request.mode, start.description, reviewer, request.expectedGrantId);
        if (previous) mainCtx.cancelStandingHarvisReview(owner.id, previous.id);
        return { ok: true, botId: owner.id, grant: mainCtx.publishObservationGrant(owner, grant) };
      } catch (_) {
        return { ok: false, code: 'WORKSTATION_MODE_NOT_SAVED', message: '权限未更改，请核对当前目标和授权。' };
      }
    });
  handle('tool:approve', (_e, req) => {
      if (mainCtx.remoteExecution?.approvals.has(String(req && req.id || ''))) return mainCtx.settleRemoteApproval(req.id, req.allow === true);
      const approval = mainCtx.approvals.get(String(req && req.id || ''));
      if (!approval) return { ok: false, message: '这次授权已经结束' };
      approval.finish(req.allow === true, req.allow === true ? '' : '用户拒绝');
      return { ok: true };
    });
  handle('a2ui:respond-user-input', (event, req) => {
      if (!mainCtx.win || mainCtx.win.isDestroyed() || event.sender !== mainCtx.win.webContents ||
          event.senderFrame !== mainCtx.win.webContents.mainFrame) {
        return { ok: false, code: 'A2UI_FORBIDDEN', message: '拒绝非工作台主框架的交互请求' };
      }
      mainCtx.assertExecutionOpen();
      const requestId = typeof req?.requestId === 'string' ? req.requestId.trim() : '';
      const entry = requestId ? mainCtx.pendingUserInputs.get(requestId) : null;
      if (!entry) return { ok: false, code: 'A2UI_REQUEST_NOT_PENDING', message: '这次表单请求已结束或不存在' };
      let validated;
      try {
        validated = mainCtx.validateInteractiveSubmission({
          cardId: typeof req?.cardId === 'string' && req.cardId ? req.cardId : entry.card.cardId,
          actionId: req?.actionId,
          operationId: req?.operationId,
          payload: req?.payload,
          ...(entry.botId ? { botId: entry.botId } : {}),
          requestId: entry.requestId,
        });
      } catch (error) {
        return { ok: false, code: error.code || 'A2UI_SUBMISSION_INVALID', message: error.message };
      }
      if (validated.cardId !== entry.card.cardId) {
        return { ok: false, code: 'A2UI_SUBMISSION_INVALID', message: '交互卡片标识不匹配' };
      }
      const matchedAction = (entry.card.actions || []).find(a => a.actionId === validated.actionId && a.operationId === validated.operationId);
      if (!matchedAction) {
        return { ok: false, code: 'A2UI_SUBMISSION_INVALID', message: '无效的表单操作标识' };
      }
      if (matchedAction.actionId === 'cancel') {
        entry.finish(null, 'cancelled');
        return { ok: true, actionId: 'cancel' };
      }
      if (matchedAction.actionId !== 'submit') {
        return { ok: false, code: 'A2UI_SUBMISSION_INVALID', message: '不支持的表单操作' };
      }
      const rawAnswers = validated.payload && typeof validated.payload.answers === 'object' && !Array.isArray(validated.payload.answers)
        ? validated.payload.answers
        : null;
      if (!rawAnswers) {
        return { ok: false, code: 'A2UI_SUBMISSION_INVALID', message: '缺少回答内容' };
      }
      const cleanAnswers = Object.create(null);
      for (const q of entry.card.questions) {
        const row = Object.hasOwn(rawAnswers, q.id) ? rawAnswers[q.id] : null;
        const list = Array.isArray(row?.answers)
          ? row.answers.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean)
          : [];
        if (q.required !== false && list.length === 0) {
          return { ok: false, code: 'A2UI_USER_INPUT_REQUIRED', message: `请先填写：${q.header || q.question}` };
        }
        if (!q.isOther && Array.isArray(q.options) && q.options.length > 0 && list.length > 0) {
          const allowedLabels = new Set(q.options.map(opt => opt.label));
          if (list.some(v => !allowedLabels.has(v))) {
            return { ok: false, code: 'A2UI_SUBMISSION_INVALID', message: `选项不在允许范围内：${q.header || q.id}` };
          }
        }
        cleanAnswers[q.id] = { answers: list };
      }
      entry.finish(Object.fromEntries(Object.entries(cleanAnswers)), 'submitted');
      return { ok: true, actionId: 'submit' };
    });
  handle('screen:list', () => mainCtx.workbenchScreenList());
  require('../desktop-workbench').registerDesktopWorkbench({ handle, remote: mainCtx.remoteExecution,
      bot: id => mainCtx.desktopTools.bot(id), isRemote: mainCtx.isNodeBot, assertOpen: mainCtx.assertExecutionOpen,
      getWindow: () => mainCtx.win, dialog: mainCtx.dialog });
  mainCtx.browserWorkbench = require('../browser-workbench').registerBrowserWorkbench({
      handle, screens: mainCtx.screens, manager: mainCtx.screenManager, getWindow: () => mainCtx.win,
      bot: id => mainCtx.desktopTools.bot(id), isRemote: mainCtx.isNodeBot, remote: mainCtx.remoteExecution,
      assertTarget: mainCtx.assertScreenTarget, assertOpen: mainCtx.assertExecutionOpen, dialog: mainCtx.dialog,
      audit: event => mainCtx.toolHistory.record(event),
      captureUpload: id => {
        const runId = mainCtx.screenClaims.get(id);
        const session = runId && mainCtx.browserFileFactories.get(runId)?.(id);
        return artifact => {
          if (mainCtx.screenClaims.get(id) !== runId || (session && mainCtx.browserFileRuns.get(runId)?.get(id) !== session)) {
            throw Object.assign(new Error('选择附件期间任务已变化，请在当前任务重新选择附件'), { code: 'BROWSER_UPLOAD_SCOPE_CHANGED' });
          }
          if (session) session.grant(artifact);
        };
      }
    });
  handle('screen:control', (_e, req) => {
      const r = req || {}; mainCtx.desktopTools.bot(String(r.botId || ''));
      if (!['takeover', 'release'].includes(r.action)) return { ok: false, message: '未知控制动作' };
      if (mainCtx.isNodeBot(r.botId)) return mainCtx.remoteExecution.screen(r.botId, 'control', { ...r, command: r.action });
      if (r.hostId !== undefined || r.screenDriverId !== undefined || r.screenId !== undefined) mainCtx.assertScreenTarget(r.botId, r);
      return mainCtx.changeScreenControl(r.botId, r.action);
    });
  handle('screen:show', (_e, req) => {
      const r = req || {}; mainCtx.desktopTools.bot(String(r.botId || ''));
      if (mainCtx.isNodeBot(r.botId)) return mainCtx.remoteExecution.screen(r.botId, r.visible === false ? 'status' : 'control', { ...r, command: 'takeover' });
      if (r.hostId !== undefined || r.screenDriverId !== undefined || r.screenId !== undefined) mainCtx.assertScreenTarget(r.botId, r);
      if (r.visible !== false) { const control = mainCtx.changeScreenControl(r.botId, 'takeover'); if (!control.ok) return control; }
      return mainCtx.screens.show(r.botId, r.visible !== false);
    });
  handle('screen:open', async (_e, req) => {
      const r = req || {};
      const id = String(r.botId || ''); mainCtx.desktopTools.bot(id);
      if (mainCtx.isNodeBot(id)) return mainCtx.remoteExecution.screen(id, 'open', r);
      if (r.hostId !== undefined || r.screenDriverId !== undefined || r.screenId !== undefined) mainCtx.assertScreenTarget(id, r);
      const control = mainCtx.changeScreenControl(id, 'takeover');
      if (!control.ok) return control;
      const validate = () => { mainCtx.assertExecutionOpen(); mainCtx.desktopTools.bot(id); mainCtx.assertScreenTarget(id, r); };
      return mainCtx.screens.navigate(id, r.url, { actor: 'human', beforeAcquire: validate, beforeDispatch: validate });
    });
  handle('screen:capture', async (_e, req) => {
      const id = typeof req === 'string' ? req : String(req && req.botId || ''); mainCtx.desktopTools.bot(id);
      if (mainCtx.isNodeBot(id)) return mainCtx.remoteExecution.screen(id, 'capture', typeof req === 'object' ? req : {});
      if (req && typeof req === 'object' && (req.hostId !== undefined || req.screenDriverId !== undefined || req.screenId !== undefined)) mainCtx.assertScreenTarget(id, req);
      return mainCtx.screens.capture(id, { actor: 'human', persist: !(req && req.persist === false) });
    });
  handle('screen:act', async (_e, req) => {
      const r = req || {};
      mainCtx.desktopTools.bot(String(r.botId || ''));
      if (mainCtx.isNodeBot(r.botId)) return mainCtx.remoteExecution.screen(r.botId, 'input', r);
      if (r.hostId !== undefined || r.screenDriverId !== undefined || r.screenId !== undefined) mainCtx.assertScreenTarget(r.botId, r);
      return mainCtx.screens.act(String(r.botId || ''), r.action, { actor: 'human' });
    });
  handle('screen:close', (_e, req) => {
      const id = typeof req === 'string' ? req : req?.botId;
      return mainCtx.isNodeBot(id) ? mainCtx.remoteExecution.screen(id, 'close', typeof req === 'object' ? req : {}) : mainCtx.screens.close(String(id || ''));
    });
  handle('screen:status', (_e, botId) => mainCtx.isNodeBot(botId) ? mainCtx.remoteExecution.screen(botId, 'status') : mainCtx.screens.status(String(botId || '')));
  handle('screen:shots', (_e, botId) => mainCtx.isNodeBot(botId) ? { ok: true, shots: [], remote: true } : mainCtx.screens.shots(String(botId || ''), 8));
  handle('screen:reveal', (_e, botId) => {
      if (mainCtx.isNodeBot(botId)) return { ok: false, message: '截图保存在节点，当前版本请使用屏幕预览' };
      const dir = mainCtx.screens.shotsDir(String(botId || ''));
      try {
        mainCtx.fs.mkdirSync(dir, { recursive: true });
        mainCtx.shell.showItemInFolder(dir);
        return { ok: true, dir };
      } catch (e) {
        return { ok: false, message: e.message };
      }
    });
  handle('screen:describe', async (_e, req) => {
      const r = req || {};
      return mainCtx.describeScreen(String(r.botId || ''), r.model, r.prompt);
    });
  return {};
}

module.exports = { registerSettingsModelsIpc };
