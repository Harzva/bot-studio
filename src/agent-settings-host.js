'use strict';

// The desktop binds this factory once. Model requests never select an actor,
// approval callback, profile directory, or execution directory.
const { normalizeRoleLabels } = require('./bot-role-labels');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createAgentSettingsService, ASSERT_MODEL_LEASE } = require('./agent-settings-service');
const { loadBotSettingsSource } = require('./bot-settings-source');
const { readClassSettings, applyClassSettings } = require('./bot-settings-state');
const { snapshotBotSettings } = require('./workspace-bot-instance');
const { validBotId } = require('./persistence');
const { normalizeSidebarPreferences } = require('./sidebar-preferences');
const clone = value => structuredClone(value);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function pick(input, fields) { return Object.fromEntries(fields.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])); }
function preferenceRevision(state) {
  const value = state.settingsPreferencesRevision === undefined ? 0 : state.settingsPreferencesRevision;
  if (!Number.isSafeInteger(value) || value < 0) fail('SETTINGS_RECOVERY_REQUIRED', '显示偏好配置版本无效。');
  return value;
}

function createAgentSettingsHost({ home, getState, commitState, getOrganization = () => null,
  getWorkspaceService, config, pluginManager, ownerAction, approve, audit, assertOpen = () => {} } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') ||
      [getState, commitState, getOrganization, assertOpen].some(fn => typeof fn !== 'function') ||
      getWorkspaceService !== undefined && typeof getWorkspaceService !== 'function') {
    fail('SETTINGS_HOST_INVALID', '设置宿主需要固定目录及可信状态适配器。');
  }
  const hostHome = path.resolve(home);
  function ready(ctx) { assertOpen(); ctx?.signal?.throwIfAborted(); ctx?.assertAuthorized?.(); }
  async function beforeCommit(ctx) {
    ready(ctx);
    if (ctx.hostBeforeCommit !== undefined) {
      if (typeof ctx.hostBeforeCommit !== 'function') fail('SETTINGS_HOST_INVALID', '设置宿主守卫无效。');
      if (await ctx.hostBeforeCommit() === false) fail('SETTINGS_SCOPE_DENIED', '当前配置变更已失效。');
    }
    ready(ctx);
  }
  async function workspace(ctx) {
    if (typeof getWorkspaceService !== 'function') fail('SETTINGS_UNAVAILABLE', '当前宿主未接入工作空间。');
    ready(ctx); const service = await getWorkspaceService(); ready(ctx);
    if (!service) fail('SETTINGS_UNAVAILABLE', '工作空间尚未就绪。');
    return service;
  }
  function commit(next, ctx) {
    ready(ctx); const result = commitState(next, ctx);
    if (result && typeof result.then === 'function') fail('SETTINGS_HOST_INVALID', '状态提交必须在最终授权检查后同步完成。');
    if (result === false || result?.ok === false) fail(result?.code || 'SETTINGS_WRITE_FAILED', '设置未保存。');
  }
  function preferences() {
    assertOpen(); const state = getState();
    return { revision: preferenceRevision(state), profile: {
      showProgress: state.showProgress !== false, showBotInteractions: state.showBotInteractions !== false,
      showToolDetails: state.showToolDetails === true, developerMode: state.developerMode === true,
      chatHistorySide: state.chatHistorySide === 'right' ? 'right' : 'left',
      companionMode: ['quiet', 'natural', 'lively'].includes(state.companionMode) ? state.companionMode : 'natural',
      boardLayout: state.boardLayout === 'stack' ? 'stack' : 'grid',
      botRoleLabels: normalizeRoleLabels(state.botRoleLabels),
      ...normalizeSidebarPreferences(state)
    } };
  }
  function validateConnections(patch) {
    if (Object.hasOwn(patch, 'harness') && !['', 'dsh', 'pi', 'legacy'].includes(patch.harness)) {
      fail('SETTINGS_DRIVER_UNKNOWN', '请选择当前宿主支持的 dsh、pi 或 legacy 执行内核。');
    }
    if (Object.hasOwn(patch, 'providerId') && patch.providerId !== '') {
      const source = typeof config?.view === 'function' ? config.view() : config;
      if (!Array.isArray(source?.profiles) || !source.profiles.some(profile => profile?.id === patch.providerId)) {
        fail('SETTINGS_CONNECTION_UNKNOWN', '模型连接不存在，请先通过连接设置添加或选择已有连接。');
      }
    }
  }
  function recordTarget(record, args) {
    if (!record || !validBotId(record.instanceId) || record.botId !== args.botId || record.spaceId !== args.spaceId) {
      fail('SETTINGS_SCOPE_DENIED', '工作空间实例已变化，请重新读取。');
    }
    return path.join(hostHome, 'org-workspaces', 'executors', 'workspace-instances', record.instanceId);
  }
  async function pluginTarget(args, ctx) {
    ready(ctx);
    if (args.target === 'class') return { rootDir: path.join(hostHome, 'dsh'), botId: args.botId };
    if (args.target !== 'instance') fail('SETTINGS_INVALID', '插件仅属于 Bot 类或空间实例。');
    const service = await workspace(ctx), record = service.instance(pick(args, ['spaceId', 'botId']));
    ready(ctx); const rootDir = recordTarget(record, args);
    return { rootDir, botId: args.botId, service, instanceId: record.instanceId, spaceId: args.spaceId };
  }
  function currentPluginTarget(target, ctx) {
    ready(ctx);
    if (target.service && target.service.instance({ spaceId: target.spaceId, botId: target.botId }).instanceId !== target.instanceId) {
      fail('SETTINGS_SCOPE_DENIED', '插件目标实例已被替换。');
    }
  }
  function acknowledge(service, ctx, destination, message) {
    if (typeof service?.acknowledgeConfiguration === 'function') service.acknowledgeConfiguration(ctx.runId, destination, message);
  }
  function memories(view, args) {
    const query = (args.query || '').toLocaleLowerCase();
    return (Array.isArray(view?.memories) ? view.memories : []).filter(item => item && item.kind === 'bot-space' &&
      item.ownerBotId === args.botId && item.orgSpaceId === args.spaceId && item.deleted !== true &&
      (!query || String(item.text || '').toLocaleLowerCase().includes(query))).slice(0, args.limit || 20).map(clone);
  }
  const adapters = {
    getState, getOrganization,
    readClass(botId, ctx) { ready(ctx); return readClassSettings(getState(), botId); },
    async updateClass(args, ctx) {
      await beforeCommit(ctx); ready(ctx); validateConnections(args.patch);
      const next = applyClassSettings(getState(), args); commit(next, ctx);
      return readClassSettings(getState(), args.botId);
    },
    async readPreferences(ctx) { ready(ctx); return preferences(); },
    async updatePreferences(args, ctx) {
      await beforeCommit(ctx); const state = getState(), revision = preferenceRevision(state);
      if (revision !== args.expectedRevision) fail('STALE_REVISION', '显示偏好版本已变化，请重新读取。');
      if (revision === Number.MAX_SAFE_INTEGER) fail('SETTINGS_LIMIT', '显示偏好版本已达上限。');
      commit({ ...state, ...clone(args.patch), settingsPreferencesRevision: revision + 1 }, ctx);
      return preferences();
    },
    loadSource: loadBotSettingsSource,
    ...(typeof getWorkspaceService !== 'function' ? {} : {
      async readInstance(args, ctx) { const service = await workspace(ctx); const record = service.instance(pick(args, ['spaceId', 'botId'])); ready(ctx);
        return { ...record, profile: snapshotBotSettings(record.profile, { includeSkills: true }) }; },
      async updateInstance(args, ctx) {
        const service = await workspace(ctx); await beforeCommit(ctx); ready(ctx); validateConnections(args.patch);
        return service.saveInstance(pick(args, ['spaceId', 'botId', 'expectedRevision', 'patch']), { runId: ctx.runId });
      },
      async getClassAssets(args, ctx) {
        const service = await workspace(ctx), result = service.classAssetCatalog(pick(args, ['botId'])); ready(ctx); return result;
      },
      async readClassAssets(args, ctx) {
        const service = await workspace(ctx), result = service.classAssetRelease(pick(args, ['botId', 'version'])); ready(ctx); return result;
      },
      async publishClassAssets(args, ctx) {
        const service = await workspace(ctx); await beforeCommit(ctx); ready(ctx);
        return service.publishClassAssets(pick(args, ['botId', 'expectedRevision', 'knowledge', 'skills']));
      },
      async withdrawClassAssets(args, ctx) {
        const service = await workspace(ctx); await beforeCommit(ctx); ready(ctx);
        return service.withdrawClassAssets(pick(args, ['botId', 'expectedRevision', 'version']), { runId: ctx.runId });
      },
      async bindClassAssets(args, ctx) {
        const service = await workspace(ctx); await beforeCommit(ctx); ready(ctx);
        return service.bindClassAssets(pick(args, ['spaceId', 'botId', 'expectedRevision', 'version', 'disabledSkillIds']), { runId: ctx.runId });
      },
      async instanceFiles(args, ctx) {
        const service = await workspace(ctx);
        if (['write', 'remove'].includes(args.action)) await beforeCommit(ctx);
        ready(ctx);
        const result = service.instanceFiles(pick(args, ['spaceId', 'botId', 'action', 'name', 'content', 'expectedRevision']), { runId: ctx.runId });
        // A mutation may intentionally end the old-config turn. Its durable
        // receipt is returned rather than repeating authorization as a write.
        if (!['write', 'remove'].includes(args.action)) ready(ctx);
        return result;
      },
      async readWorkspace(args, ctx) { const service = await workspace(ctx), result = service.profile({ spaceId: args.spaceId }); ready(ctx); return result; },
      async updateWorkspace(args, ctx) {
        const service = await workspace(ctx);
        // Omitted bindings retain their current associations; the profile
        // store still rejects references removed by the proposed profile.
        await beforeCommit(ctx); ready(ctx);
        const current = service.profile({ spaceId: args.spaceId });
        return service.saveProfile({ spaceId: args.spaceId, expectedRevision: args.expectedRevision,
          profile: args.patch, bindings: args.bindings === undefined ? current.bindings : args.bindings }, { runId: ctx.runId });
      },
      async readMemory(args, ctx) { const service = await workspace(ctx);
        const result = service.view({ spaceId: args.spaceId, botId: args.botId, mode: 'private' }); ready(ctx); return memories(result, args); },
      async writeMemory(args, ctx) {
        const service = await workspace(ctx); await beforeCommit(ctx);
        let command;
        if (args.id !== undefined) {
          const found = memories(service.view({ spaceId: args.spaceId, botId: args.botId, mode: 'private' }), { ...args, query: '', limit: 100 }).find(item => item.id === args.id);
          if (!found) fail('SETTINGS_SCOPE_DENIED', '只能修改自己在本空间可见的实例记忆。');
          if (args.expectedVersion !== found.version) fail('STALE_VERSION', '实例记忆已变化，请重新读取。');
          command = { type: 'revise', id: found.id, text: args.text, expectedVersion: args.expectedVersion };
        } else {
          if (args.expectedVersion !== undefined) fail('SETTINGS_INVALID', '新增记忆不接受旧记录版本。');
          command = { type: 'remember', record: { id: 'memory_' + randomUUID(), kind: 'bot-space',
            ownerBotId: args.botId, orgSpaceId: args.spaceId, text: args.text } };
        }
        ready(ctx);
        const view = service.memory({ spaceId: args.spaceId, botId: args.botId, command });
        const items = memories(view, { ...args, query: '', limit: 100 });
        const id = command.id || command.record.id, saved = items.find(item => item.id === id);
        acknowledge(service, ctx, { spaceId: args.spaceId, botId: args.botId }, '本空间实例记忆已保存，新记忆从下一轮生效。');
        return { ok: true, committed: true, ...(saved ? { memory: saved } : { readbackRequired: true }) };
      }
    }),
    ...(typeof approve !== 'function' ? {} : { approve }),
    ...(typeof audit !== 'function' ? {} : { audit }),
    ...(typeof ownerAction !== 'function' ? {} : { ownerAction })
  };
  if (pluginManager) adapters.plugins = {
    getCatalog(_args, ctx) { ready(ctx); return pluginManager.catalogView(); },
    async list(args, ctx) { ready(ctx); const result = await pluginManager.list({ ...pick(args, ['indexUrl', 'packageName']), signal: ctx.signal }); ready(ctx); return result; },
    async inspect(args, ctx) { const target = await pluginTarget(args, ctx); currentPluginTarget(target, ctx);
      const result = await pluginManager.inspect({ ...pick(target, ['rootDir', 'botId']), signal: ctx.signal }); currentPluginTarget(target, ctx); return result; },
    async configure(args, ctx) {
      const target = await pluginTarget(args, ctx); currentPluginTarget(target, ctx);
      const result = await pluginManager.configure({ ...pick(args, ['plugins', 'expectedRevision', 'capabilityIds', 'workbench', 'specialization']),
        ...pick(target, ['rootDir', 'botId']), signal: ctx.signal }, { assertCurrent: async () => { currentPluginTarget(target, ctx); await beforeCommit(ctx); currentPluginTarget(target, ctx); } });
      if (result?.ok === false) return result;
      // The canonical plugin commit has happened. Advancing the target's
      // ordinary settings version invalidates its old model turns as well.
      // A later failure must preserve this already-committed receipt.
      try {
        currentPluginTarget(target, ctx); await beforeCommit(ctx); currentPluginTarget(target, ctx);
        let settingsRevision;
        if (target.service) {
          const record = target.service.instance({ spaceId: target.spaceId, botId: target.botId });
          const saved = target.service.saveInstance({ spaceId: target.spaceId, botId: target.botId,
            expectedRevision: record.revision, patch: { name: record.profile.name } }, { runId: ctx.runId });
          settingsRevision = saved.revision;
        } else {
          const current = readClassSettings(getState(), target.botId);
          const next = applyClassSettings(getState(), { botId: target.botId, expectedRevision: current.revision,
            patch: { name: current.profile.name } });
          commit(next, ctx); settingsRevision = current.revision + 1;
        }
        acknowledge(target.service, ctx, { spaceId: target.spaceId, botId: target.botId }, '本空间插件配置已保存，新配置从下一轮生效。');
        return { ...result, committed: true, settingsStampApplied: true, settingsRevision };
      } catch (error) {
        return { ...result, ok: true, committed: true, settingsStampApplied: false, readbackRequired: true,
          stampError: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'SETTINGS_STAMP_FAILED' };
      }
    },
    async install(args, ctx) {
      const target = await pluginTarget(args, ctx); currentPluginTarget(target, ctx);
      const before = await pluginManager.inspect({ ...pick(target, ['rootDir', 'botId']), signal: ctx.signal }); currentPluginTarget(target, ctx);
      if (before.revision !== args.expectedRevision) fail('STALE_REVISION', '插件配置已变化，请重新读取。');
      return pluginManager.install({ ...pick(args, ['indexUrl', 'packageName', 'version', 'id', 'capabilities', 'workbench']), signal: ctx.signal },
        { authorize: async detail => {
          currentPluginTarget(target, ctx); await beforeCommit(ctx); currentPluginTarget(target, ctx);
          if (typeof approve !== 'function') return false;
          const action = detail.phase === 'prepare' ? 'plugins.install.prepare'
            : detail.phase === 'admit' && detail.inspectRunsPluginCode === true ? 'plugins.install.inspect' : null;
          const approved = action ? await approve({ ...detail, action,
            target: args.target, botId: args.botId, ...(args.spaceId ? { spaceId: args.spaceId } : {}) }, ctx) : true;
          currentPluginTarget(target, ctx); await beforeCommit(ctx); currentPluginTarget(target, ctx);
          return approved === true || approved?.approved === true;
        } });
    }
  };
  const service = createAgentSettingsService(adapters);
  function depsFor(actor, hostCtx = {}) {
    assertOpen(); const deps = service.depsFor(actor);
    const trusted = Object.freeze({ ...hostCtx });
    return Object.freeze(Object.fromEntries(Object.entries(deps).map(([name, method]) => [name,
      // Execution identity and guards remain host-owned. The tool policy may
      // only shorten the lifetime with its deadline signal; it cannot replace
      // an aborted host signal with a fresh one or supply a different actor.
      (input, toolCtx) => {
        assertOpen();
        const signal = toolCtx?.signal ? AbortSignal.any([...(trusted.signal ? [trusted.signal] : []), toolCtx.signal]) : trusted.signal;
        const assertLease = toolCtx?.[ASSERT_MODEL_LEASE];
        return method(input, { ...trusted, signal, ...(assertLease === undefined ? {} : { [ASSERT_MODEL_LEASE]: assertLease }) });
      }])));
  }
  async function prepareWorkspaceRuntime({ bot, scope, rootDir, signal } = {}) {
    assertOpen(); signal?.throwIfAborted();
    if (!pluginManager) return {};
    if (!bot || !validBotId(bot.id) || !scope || scope.botId !== bot.id || !validBotId(scope.orgSpaceId) ||
        typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) fail('SETTINGS_SCOPE_DENIED', '空间运行身份或目标目录无效。');
    const ctx = { signal }, workspaceService = await workspace(ctx);
    const record = workspaceService.instance({ spaceId: scope.orgSpaceId, botId: bot.id });
    const args = { spaceId: scope.orgSpaceId, botId: bot.id }, canonical = recordTarget(record, args);
    if (bot.workspaceInstanceId !== record.instanceId || bot.workspaceInstanceRevision !== record.revision) fail('SETTINGS_SCOPE_DENIED', '运行实例版本已变化。');
    const profileArgs = { rootDir: canonical, botId: bot.id, signal };
    const expected = await pluginManager.inspect(profileArgs);
    const configuration = await pluginManager.getConfiguration(profileArgs);
    assertOpen(); signal?.throwIfAborted();
    const current = workspaceService.instance(args);
    if (current.instanceId !== record.instanceId || current.revision !== record.revision) fail('SETTINGS_SCOPE_DENIED', '准备期间空间实例已变化。');
    let acceptedRecord = record;
    const immutableRecord = value => JSON.stringify({ ...value, revision: undefined, sharedAssets: undefined,
      profile: { ...value.profile, persona: undefined, skills: undefined } });
    async function guardCanonical() {
      assertOpen(); signal?.throwIfAborted();
      const before = workspaceService.instance(args);
      if (before.instanceId !== acceptedRecord.instanceId || before.revision !== acceptedRecord.revision) fail('SETTINGS_SCOPE_DENIED', '运行配置准备期间实例已变化。');
      const actual = await pluginManager.inspect(profileArgs);
      assertOpen(); signal?.throwIfAborted();
      const after = workspaceService.instance(args);
      if (after.instanceId !== acceptedRecord.instanceId || after.revision !== acceptedRecord.revision || actual.revision !== expected.revision) {
        fail('SETTINGS_CONFIGURATION_CHANGED', '空间实例或插件装配已变化，旧轮已失效。');
      }
    }
    // This closure is returned only to the trusted executor. The executor calls
    // it immediately after its own synchronous RSI mutation and exact readback.
    async function acceptInstanceRevision(oldRevision, newRevision) {
      assertOpen(); signal?.throwIfAborted();
      if (oldRevision !== acceptedRecord.revision || !Number.isSafeInteger(newRevision) || newRevision !== oldRevision + 1) {
        fail('SETTINGS_CONFIGURATION_CHANGED', 'RSI 续行实例版本无效。');
      }
      const before = workspaceService.instance(args);
      if (before.revision !== newRevision || immutableRecord(before) !== immutableRecord(acceptedRecord)) {
        fail('SETTINGS_CONFIGURATION_CHANGED', 'RSI 期间其他实例配置已变化。');
      }
      const actual = await pluginManager.inspect(profileArgs);
      assertOpen(); signal?.throwIfAborted();
      const after = workspaceService.instance(args);
      if (JSON.stringify(before) !== JSON.stringify(after) || actual.revision !== expected.revision) {
        fail('SETTINGS_CONFIGURATION_CHANGED', 'RSI 期间实例或插件装配已变化。');
      }
      acceptedRecord = after;
    }
    await guardCanonical();
    const prepared = configuration === null ? null : await pluginManager.ensureConfiguration({ rootDir, botId: bot.id, configuration, signal });
    await guardCanonical();
    return { getPluginCatalog: () => { assertOpen(); return pluginManager.getCatalog(); },
      allowedPluginTools: prepared?.allowedTools || [], guardCanonical, acceptInstanceRevision };
  }
  return Object.freeze({ depsFor, prepareWorkspaceRuntime });
}

module.exports = { createAgentSettingsHost };
