'use strict';

// Only a trusted host may bind an actor. Model arguments describe a target,
// never the identity, role, grants, execution directory or approval of a caller.
const { normalizeRoleLabels, ROLES, LANGUAGES, DEFAULT_ROLE_LABELS } = require('./bot-role-labels');
const { createHash } = require('node:crypto');
const { validBotId } = require('./persistence');
const { primaryIdentity } = require('./primary-identity');
const { normalizeBotSettings, snapshotBotSettings, PROFILE_FIELDS } = require('./workspace-bot-instance');
const { normalizeProfile: normalizeWorkspaceProfile } = require('./workspace-meta-profile');
const { normalizeContent: normalizeClassAssets } = require('./bot-class-assets');
const { normalizeSidebarPreferences } = require('./sidebar-preferences');
const { SETTINGS_DEFINITIONS, settingDefinition, validateSettingArgs } = require('./agent-settings-catalog');

// A host-only, additional constraint. It is never serialized into a tool's
// arguments and never replaces the actor, scope or owner approval checks.
const ASSERT_MODEL_LEASE = Symbol('assert model lease for delegated settings');
function checkEffect(ctx) {
  check(ctx.signal);
  if (ctx[ASSERT_MODEL_LEASE] !== undefined) ctx[ASSERT_MODEL_LEASE]();
}

const LIMITS = Object.freeze({ bytes: 512 * 1024, depth: 12, properties: 100, items: 500, page: 20 });
const PERMISSIONS = Object.freeze(['toolsEnabled', 'containerEnabled']);
const TARGETS = Object.freeze(['class', 'instance', 'workspace', 'preferences']);
const PREFS = Object.freeze({ showProgress: 'boolean', showBotInteractions: 'boolean', showToolDetails: 'boolean',
  developerMode: 'boolean',
  chatHistorySide: ['left', 'right'], companionMode: ['quiet', 'natural', 'lively'], boardLayout: ['stack', 'grid'],
  sidebarViews: 'sidebar', sidebarSwitchStyle: 'sidebar', sidebarNavigationMode: 'sidebar', botRoleLabels: 'roleLabels' });

const entries = [
  ['class.read', 'bot', 'read', 'self', 'readClass'],
  ['class.update', 'bot', 'write', 'self', 'updateClass'],
  ['class.import', 'bot', 'write', 'self', 'loadSource'],
  ['instance.read', 'instance', 'read', 'member', 'readInstance'],
  ['instance.update', 'instance', 'write', 'member', 'updateInstance'],
  ['instance.import', 'instance', 'write', 'member', 'loadSource'],
  ['workspace.read', 'workspace', 'read', 'member', 'readWorkspace'],
  ['workspace.update', 'workspace', 'write', 'leader', 'updateWorkspace'],
  ['preferences.read', 'appearance', 'read', 'primary', 'readPreferences'],
  ['preferences.update', 'appearance', 'write', 'primary', 'updatePreferences'],
  ['plugins.catalog', 'plugins', 'read', 'self', 'plugins'],
  ['plugins.list', 'plugins', 'read', 'self', 'plugins'],
  ['plugins.inspect', 'plugins', 'read', 'member', 'plugins'],
  ['plugins.configure', 'plugins', 'write', 'leader', 'plugins', true],
  ['plugins.install', 'plugins', 'write', 'leader', 'plugins', true],
  ['memory.read', 'memory', 'read', 'private-self', 'readMemory'],
  ['memory.write', 'memory', 'write', 'private-self', 'writeMemory'],
  ['shared.catalog', 'shared', 'read', 'member', 'getClassAssets'],
  ['shared.read', 'shared', 'read', 'member', 'readClassAssets'],
  ['shared.publish', 'shared', 'write', 'primary', 'publishClassAssets', true],
  ['shared.withdraw', 'shared', 'write', 'primary', 'withdrawClassAssets', true],
  ['shared.bind', 'shared', 'write', 'member', 'bindClassAssets', true],
  ['instance-files.list', 'instance-files', 'read', 'private-self', 'instanceFiles'],
  ['instance-files.read', 'instance-files', 'read', 'private-self', 'instanceFiles'],
  ['instance-files.write', 'instance-files', 'write', 'private-self', 'instanceFiles'],
  ['instance-files.remove', 'instance-files', 'write', 'private-self', 'instanceFiles']
];
// These are reviewed UI intents, not IPC channel names. The host exposes only
// the intents it can actually execute, with the existing lifecycle guards.
const ownerEntries = [
  // The other Magpie actions are defined by SETTINGS_CATALOG, including their
  // plugin domain and readback schema. Installation remains a separate intent.
  ['magpie.install', 'connections', true],
  ['connections.list', 'connections', false], ['connections.upsert', 'connections', true],
  ['connections.select', 'connections', true], ['connections.test', 'connections', false],
  ['connections.models', 'connections', false], ['connections.summary-model', 'connections', true],
  ['node.status', 'host', false], ['node.configure', 'host', true], ['node.test', 'host', true],
  ['cli.list', 'execution', false], ['cli.configure', 'execution', true],
  ['cli.bind', 'execution', true], ['cli.unbind', 'execution', true],
  ['channels.status', 'connections', false], ['channels.bind', 'connections', true],
  ['channels.unbind', 'connections', true], ['channels.access', 'connections', true],
  ['meta.export', 'migration', false], ['meta.import', 'migration', true],
  ['bot.create', 'bot', true], ['bot.remove', 'bot', true], ['primary.change', 'bot', true],
  ['companion.status', 'appearance', false], ['companion.set-enabled', 'appearance', true],
  ['bot.hide', 'appearance', true], ['bot.restore', 'appearance', true],
  ['files.list', 'files', false], ['files.read', 'files', true], ['files.import', 'files', true],
  ['files.remove', 'files', true], ['files.share', 'files', true],
  ['skills.list', 'skills', false], ['skills.add', 'skills', true], ['skills.update', 'skills', true],
  ['skills.remove', 'skills', true], ['skills.share', 'skills', true],
  ['control-plane.status', 'skills', false], ['control-plane.diff', 'skills', false],
  ['control-plane.propose-sync', 'skills', false], ['control-plane.apply-sync', 'skills', true],
  ['control-plane.rollback-sync', 'skills', true],
  ['memory.clear', 'memory', true], ['memory.summarize', 'memory', true],
  ['vault.status', 'files', false], ['vault.configure', 'files', true], ['vault.sync', 'files', true],
  ['cloud.status', 'host', false], ['cloud.prepare', 'host', true], ['cloud.deploy', 'host', true],
  ['state.export', 'migration', true], ['state.import', 'migration', true], ['state.reset', 'migration', true]
];
const SETTINGS_CAPABILITIES = Object.freeze([
  ...SETTINGS_DEFINITIONS.map(({ id, domain, operation, sensitive, title, access = 'primary' }) =>
    Object.freeze({ id, domain, operation, sensitive, title, access, adapter: 'ownerAction' })),
  ...entries.map(([id, domain, operation, access, adapter, sensitive = false]) => Object.freeze({ id, domain, operation, access, adapter, sensitive })),
  ...ownerEntries.map(([id, domain, sensitive]) => Object.freeze({ id, domain,
    operation: sensitive ? 'write' : 'read', access: 'primary', adapter: 'ownerAction', sensitive }))
]);
const CAPABILITIES = new Map(SETTINGS_CAPABILITIES.map(item => [item.id, item]));

function fail(code, message, details) { throw Object.assign(new Error(message), { code }, details || {}); }
function check(signal) { if (signal?.aborted) fail('ABORTED', '设置操作已取消。'); }
function object(value, allowed, required = []) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) ||
      required.some(key => !Object.hasOwn(value, key))) fail('SETTINGS_INVALID', '设置请求包含不支持的字段或不是普通数据。');
  return value;
}
function data(value, depth = 0) {
  if (depth > LIMITS.depth) fail('SETTINGS_INVALID', '设置数据嵌套过深。');
  if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > LIMITS.items || Reflect.ownKeys(value).length !== value.length + 1) {
      fail('SETTINGS_INVALID', '设置列表必须是有界的普通数据。');
    }
    return Array.from({ length: value.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('SETTINGS_INVALID', '设置列表不能包含访问器或空项。');
      return data(descriptor.value, depth + 1);
    });
  }
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length > LIMITS.properties) {
    fail('SETTINGS_INVALID', '设置必须为有界的普通数据。');
  }
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key) || !Object.hasOwn(descriptor, 'value')) {
      fail('SETTINGS_INVALID', '设置不能包含原型字段或访问器。');
    }
    out[key] = data(descriptor.value, depth + 1);
  }
  return out;
}
function boundedData(value) {
  const clean = data(value);
  if (Buffer.byteLength(JSON.stringify(clean)) > LIMITS.bytes) fail('SETTINGS_INVALID', '设置请求超过大小上限。');
  return clean;
}
function id(value) { if (!validBotId(value)) fail('SETTINGS_INVALID', 'Bot 或空间标识无效。'); return value; }
function revision(value) { if (!Number.isSafeInteger(value) || value < 0) fail('SETTINGS_INVALID', '请提供有效的配置版本。'); return value; }
function pluginRevision(input) {
  if (!Object.hasOwn(input, 'expectedRevision') || input.expectedRevision !== null &&
      (typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision))) {
    fail('SETTINGS_INVALID', '请提供已读取的插件 Profile SHA256 版本；仅不存在的 Profile 使用 null。');
  }
  return input.expectedRevision;
}
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function sanitizePublicUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash && !/[?#]/.test(trimmed)) {
      return u.pathname === '/' && !trimmed.endsWith('/') ? u.origin : (u.origin + u.pathname);
    }
  } catch (_) {}
  return '[无效地址已隐藏]';
}

function publicData(value, depth = 0) {
  if (depth > 12) return '[过深]';
  if (typeof value === 'string') return value.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]');
  if (Array.isArray(value)) return value.slice(0, 500).map(item => publicData(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/api.?key|secret|password|authorization|credential|token|^env$|^configPath$|^vaultDir$|^modulePath$|^bundlePath$/i.test(key)) {
        if (typeof item === 'boolean' && /^has/i.test(key)) out[key] = item;
        continue;
      }
      if (/^(?:baseUrl|gatewayUrl|url|endpoint)$/i.test(key) && typeof item === 'string') {
        out[key] = sanitizePublicUrl(item);
        continue;
      }
      out[key] = publicData(item, depth + 1);
    }
    return out;
  }
  return value;
}
function preferences(raw, partial = false) {
  object(raw, Object.keys(PREFS));
  const out = normalizeSidebarPreferences(raw, { partial: true });
  for (const [key, type] of Object.entries(PREFS)) {
    if (type === 'sidebar') continue;
    if (type === 'roleLabels') { if (Object.hasOwn(raw,key)) out[key] = normalizeRoleLabels(raw[key]); continue; }
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (Array.isArray(type) ? !type.includes(value) : typeof value !== type) fail('SETTINGS_INVALID', '显示偏好无效：' + key);
    out[key] = value;
  }
  if (partial && !Object.keys(out).length) fail('SETTINGS_INVALID', '没有要修改的显示偏好。');
  return out;
}

function createAgentSettingsService(options = {}) {
  if (typeof options.getState !== 'function') fail('SETTINGS_HOST_INVALID', '设置宿主未提供当前状态。');
  const host = options;
  function available(name) { return name === 'plugins' ? !!host.plugins : typeof host[name] === 'function'; }
  function adapter(name) { if (!available(name)) fail('SETTINGS_UNAVAILABLE', '此宿主尚未接入设置能力：' + name); return host[name]; }
  function current(actor) {
    const state = host.getState();
    if (!state || !Array.isArray(state.bots) || state.bots.filter(bot => bot?.id === actor.botId).length !== 1) {
      fail('SETTINGS_SCOPE_DENIED', '当前 Bot 已不可用。');
    }
    const primary = primaryIdentity(state);
    let organization = typeof host.getOrganization === 'function' ? host.getOrganization() : null;
    if (organization && typeof organization.then === 'function') fail('SETTINGS_HOST_INVALID', '组织授权快照必须同步读取。');
    if (organization?.organization) organization = organization.organization;
    const spaces = Array.isArray(organization?.spaces) ? organization.spaces : [];
    if (organization && organization.primaryBotId !== primary.primaryBotId) fail('SETTINGS_SCOPE_DENIED', '主脑与组织身份不一致，请重新核对。');
    const actorSpace = actor.spaceId === null ? null : spaces.find(space => space.id === actor.spaceId);
    if (actor.spaceId !== null && (!actorSpace || !actorSpace.memberBotIds?.includes(actor.botId))) {
      fail('SETTINGS_SCOPE_DENIED', '当前 Bot 已不属于这个空间。');
    }
    return { state, spaces, actorSpace, primary: primary.primaryStatus === 'ready' && primary.primaryBotId === actor.botId,
      leader: !!actorSpace && actorSpace.leaderBotId === actor.botId };
  }
  function target(actor, input, operation = 'read') {
    const authority = current(actor), kind = input.target || (actor.spaceId ? 'instance' : 'class');
    if (!TARGETS.includes(kind)) fail('SETTINGS_INVALID', '不支持的设置对象。');
    if (kind === 'preferences') {
      if (input.botId !== undefined || input.spaceId !== undefined) fail('SETTINGS_INVALID', '显示偏好不属于某个 Bot 或空间。');
      if (!authority.primary) fail('SETTINGS_SCOPE_DENIED', '只有当前主脑可以管理全局用户偏好。');
      return { target: kind, botId: null, spaceId: null, ...authority };
    }
    if (kind === 'class') {
      if (input.spaceId !== undefined && input.spaceId !== null) fail('SETTINGS_SCOPE_DENIED', '类模板不是空间实例，请明确选择 instance。');
      const botId = id(input.botId === undefined ? actor.botId : input.botId);
      if (!authority.primary && (actor.spaceId !== null || botId !== actor.botId)) {
        fail('SETTINGS_SCOPE_DENIED', '此会话只能管理自己的配置；空间组长不能修改全局 Bot 类。');
      }
      if (authority.state.bots.filter(bot => bot?.id === botId).length !== 1) fail('SETTINGS_NOT_FOUND', '没有这个 Bot 类。');
      return { target: kind, botId, spaceId: null, ...authority };
    }
    if (!authority.primary && actor.spaceId === null) {
      if (input.spaceId !== undefined) id(input.spaceId);
      fail('SETTINGS_SCOPE_DENIED', '当前是个人 1 对 1 私聊（未绑定组织工作空间），无法访问工作空间或空间实例设置（并非群聊）。');
    }
    const spaceId = id(input.spaceId === undefined ? actor.spaceId : input.spaceId);
    if (!authority.primary && actor.spaceId !== spaceId) {
      fail('SETTINGS_SCOPE_DENIED', '不能跨空间管理设置。');
    }
    const space = authority.spaces.find(item => item.id === spaceId);
    if (!space) fail('SETTINGS_NOT_FOUND', '没有这个工作空间。');
    if (!authority.primary && !space.memberBotIds.includes(actor.botId)) {
      fail('SETTINGS_SCOPE_DENIED', '不能跨空间管理设置。');
    }
    if (kind === 'workspace') {
      if (input.botId !== undefined) fail('SETTINGS_INVALID', '空间 Profile 不属于某个 Bot。');
      if (operation === 'write' && !authority.primary && !authority.leader) fail('SETTINGS_SCOPE_DENIED', '只有主脑或本空间组长可以修改空间 Profile。');
      return { target: kind, botId: null, spaceId, space, ...authority };
    }
    const botId = id(input.botId === undefined ? actor.botId : input.botId);
    if (!authority.primary && !authority.leader && botId !== actor.botId) fail('SETTINGS_SCOPE_DENIED', '普通 Bot 只能管理自己的空间实例。');
    if (!space.memberBotIds.includes(botId) || authority.state.bots.filter(bot => bot?.id === botId).length !== 1) {
      fail('SETTINGS_SCOPE_DENIED', '这个 Bot 不属于目标空间。');
    }
    return { target: kind, botId, spaceId, space, ...authority };
  }
  function cleanTarget(value) { return { target: value.target, ...(value.botId ? { botId: value.botId } : {}), ...(value.spaceId ? { spaceId: value.spaceId } : {}) }; }
  function guardedContext(actor, input, operation, ctx, requireManager = false) {
    return Object.freeze({ ...ctx, actor: Object.freeze({ ...actor }),
      assertAuthorized() {
        checkEffect(ctx); const actual = target(actor, input, operation);
        if (requireManager && !actual.primary && !actual.leader) fail('SETTINGS_SCOPE_DENIED', '当前 Bot 已不再拥有授予能力的管理角色。');
        return cleanTarget(actual);
      } });
  }
  function project(raw, selected) {
    if (!raw || typeof raw !== 'object') fail('SETTINGS_NOT_FOUND', '配置尚未创建或已不可用。');
    const rev = revision(raw.revision ?? raw.settingsRevision ?? 0);
    if (selected.target === 'preferences') {
      const source = raw.profile || raw.preferences || raw;
      return { target: 'preferences', revision: rev, profile: preferences(Object.fromEntries(
        Object.keys(PREFS).filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))) };
    }
    if (selected.target === 'workspace') {
      const profile = normalizeWorkspaceProfile(raw.profile);
      const bindings = {};
      for (const role of profile.roles) {
        const botId = raw.bindings?.[role.id];
        if (typeof botId === 'string' && selected.space.memberBotIds.includes(botId)) bindings[role.id] = botId;
      }
      return { ...cleanTarget(selected), revision: rev, profile, bindings };
    }
    return { ...cleanTarget(selected), revision: rev,
      ...(selected.target === 'instance' && validBotId(raw.instanceId) ? { instanceId: raw.instanceId } : {}),
      ...(selected.target === 'instance' && raw.sharedAssets ? { sharedAssets: boundedData(raw.sharedAssets) } : {}),
      profile: snapshotBotSettings(raw.profile || raw, { includeSkills: true }) };
  }
  async function read(actor, input, ctx = {}) {
    check(ctx.signal);
    const selected = target(actor, input);
    const name = { class: 'readClass', instance: 'readInstance', workspace: 'readWorkspace', preferences: 'readPreferences' }[selected.target];
    const bound = guardedContext(actor, input, 'read', ctx);
    const raw = await (selected.target === 'class' ? adapter(name)(selected.botId, bound)
      : selected.target === 'preferences' ? adapter(name)(bound) : adapter(name)(cleanTarget(selected), bound));
    check(ctx.signal); const actual = target(actor, input);
    return project(raw, actual);
  }
  async function audit(actor, selected, action, phase, details = {}) {
    if (typeof host.audit !== 'function') return;
    await host.audit({ schema: 'openbot.agent-settings-audit/1', actorBotId: actor.botId,
      actorSpaceId: actor.spaceId, ...cleanTarget(selected), action, phase, ...details });
  }
  async function approval(actor, selected, action, details, ctx, requireManager = true) {
    const guard = guardedContext(actor, cleanTarget(selected), 'write', ctx, requireManager);
    guard.assertAuthorized();
    if (typeof host.approve !== 'function') fail('SETTINGS_APPROVAL_REQUIRED', '此设置需要用户授权，当前宿主没有授权通道。');
    const answer = await host.approve({ action, ...cleanTarget(selected), ...details }, guard);
    guard.assertAuthorized();
    if (answer !== true && answer?.approved !== true) fail('SETTINGS_APPROVAL_DENIED', '用户未授权此设置变更。');
  }
  async function update(actor, input, ctx = {}, importing = false) {
    object(input, ['target', 'botId', 'spaceId', 'expectedRevision', 'patch', 'bindings'], ['expectedRevision', 'patch']);
    check(ctx.signal); const selected = target(actor, input, 'write');
    const expectedRevision = revision(input.expectedRevision);
    const before = await read(actor, cleanTarget(selected), ctx);
    target(actor, input, 'write');
    if (before.revision !== expectedRevision) fail('STALE_REVISION', '设置版本已变化，请重新读取后修改。');
    let patch;
    if (selected.target === 'preferences') patch = preferences(boundedData(input.patch), true);
    else if (selected.target === 'workspace') patch = normalizeWorkspaceProfile(boundedData(input.patch));
    else patch = normalizeBotSettings(boundedData(input.patch), { partial: true });
    if (selected.target !== 'workspace' && input.bindings !== undefined) fail('SETTINGS_INVALID', '只有空间 Profile 支持成员角色绑定。');
    let requiresManager = false;
    if (['class', 'instance'].includes(selected.target)) {
      const changes = PERMISSIONS.filter(key => Object.hasOwn(patch, key) && patch[key] !== before.profile[key]);
      if (importing && changes.length) fail('SETTINGS_IMPORT_PERMISSION', '导入配置不能修改实际权限，请单独明确设置权限。');
      const raises = changes.filter(key => patch[key] === true);
      requiresManager = raises.length > 0;
      if (raises.length) await approval(actor, selected, 'permissions.grant', { changes: raises }, ctx);
    }
    const bindings = input.bindings === undefined ? undefined : boundedData(input.bindings);
    await audit(actor, selected, importing ? 'import' : 'update', 'intent', { expectedRevision, fields: Object.keys(patch) });
    check(ctx.signal); target(actor, input, 'write');
    const again = await read(actor, cleanTarget(selected), ctx);
    target(actor, input, 'write');
    if (again.revision !== expectedRevision) fail('STALE_REVISION', '授权或准备期间设置版本已变化，请重新读取。');
    const name = { class: 'updateClass', instance: 'updateInstance', workspace: 'updateWorkspace', preferences: 'updatePreferences' }[selected.target];
    const request = { ...cleanTarget(selected), expectedRevision, patch, ...(bindings === undefined ? {} : { bindings }) };
    const bound = guardedContext(actor, input, 'write', ctx, requiresManager);
    bound.assertAuthorized();
    const result = await adapter(name)(request, bound);
    if (result?.ok === false) {
      try { await audit(actor, selected, importing ? 'import' : 'update', 'rejected', { code: String(result.code || 'SETTINGS_WRITE_FAILED').slice(0, 80) }); } catch (_) {}
      return publicData(result);
    }
    // A committed mutation must not be misrepresented as retryable if access
    // disappears or the audit notification fails after the adapter commits.
    let auditWarning = false;
    try { await audit(actor, selected, importing ? 'import' : 'update', 'committed', { expectedRevision, fields: Object.keys(patch) }); }
    catch (_) { auditWarning = true; }
    let revoked = false;
    try { bound.assertAuthorized(); } catch (_) { revoked = true; }
    return { ok: true, committed: true, ...cleanTarget(selected),
      revision: Number.isSafeInteger(result?.revision) ? result.revision : expectedRevision + 1,
      fields: Object.keys(patch), ...(auditWarning ? { auditWarning: true } : {}),
      ...(revoked ? { accessRevoked: true, readbackRequired: true } : {}) };
  }
  function ownerSupported(action) {
    if (typeof host.ownerAction !== 'function') return false;
    if (typeof host.ownerAction.supports === 'function') return host.ownerAction.supports(action) === true;
    if (host.ownerAction.supportedActions instanceof Set) return host.ownerAction.supportedActions.has(action);
    if (Array.isArray(host.ownerAction.supportedActions)) return host.ownerAction.supportedActions.includes(action);
    return true;
  }
  function ownerAllowed(actor, authority, item) {
    if (!authority.primary) return false;
    if (item.access !== 'primary-personal') return true;
    return actor.spaceId === null && actor.mode === 'private' &&
      (typeof host.ownerAction?.allowsActor !== 'function' || host.ownerAction.allowsActor(item.id, actor) === true);
  }
  function capabilityAvailable(item) {
    if (item.adapter === 'ownerAction') return ownerSupported(item.id);
    if (item.adapter === 'plugins') {
      const method = item.id === 'plugins.catalog' ? 'getCatalog' : item.id.slice('plugins.'.length);
      return !!host.plugins && typeof host.plugins[method] === 'function';
    }
    if (item.id.endsWith('.import')) {
      const type = item.id.split('.')[0], suffix = type === 'class' ? 'Class' : 'Instance';
      return available('loadSource') && available('read' + suffix) && available('update' + suffix);
    }
    if (item.id.endsWith('.update')) {
      const reader = { class: 'readClass', instance: 'readInstance', workspace: 'readWorkspace', preferences: 'readPreferences' }[item.id.split('.')[0]];
      return available(item.adapter) && available(reader);
    }
    return available(item.adapter);
  }
  function bindActor(input) {
    object(input, ['botId', 'spaceId', 'mode'], ['botId', 'spaceId']);
    const actor = Object.freeze({ botId: id(input.botId), spaceId: input.spaceId === null ? null : id(input.spaceId), mode: input.mode === undefined ? 'private' : input.mode });
    if (!['private', 'group'].includes(actor.mode)) fail('SETTINGS_INVALID', '宿主设置会话模式无效。');
    current(actor);
    return actor;
  }
  function depsFor(input) {
    const actor = bindActor(input);
    return Object.freeze({
      async settingsDescribe(input = {}, ctx = {}) {
        object(input, ['domain', 'offset', 'limit', 'actionId', 'query']); check(ctx.signal); const authority = current(actor);
        if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 200 || input.query.includes('\0'))) fail('SETTINGS_INVALID', '设置搜索词无效。');
        const query = (input.query || '').trim().toLocaleLowerCase();
        const aliases = { bot: '机器人 主脑 主BOT 超级大脑 名称 角色 模型 权限 标签 persona model permissions labels',
          instance: '实例 BOT 设置', workspace: '工作空间 小组 组长 Profile 工作台 workbench', appearance: '外观 显示 偏好 主题 语言 标签 徽章 中英文 sidebar labels',
          execution: '执行器 CLI ACP 模型 思考强度 绑定 reasoning', connections: '连接 模型 API 密钥 渠道 Telegram 飞书 MCP',
          plugins: '插件 DSH Profile preset workbench 工作台', memory: '记忆 摘要', shared: '共享 知识 技能',
          skills: '技能', files: '文件 仓库', 'instance-files': '实例 私有文件', migration: '导入 导出 备份 迁移 重置', host: '节点 云 主机 Node', permissions: '权限 监督 supervision' };
        const offset = input.offset === undefined ? 0 : revision(input.offset);
        const limit = input.limit === undefined ? LIMITS.page : revision(input.limit);
        if (limit < 1 || limit > LIMITS.page || input.domain !== undefined && typeof input.domain !== 'string') fail('SETTINGS_INVALID', '能力查询分页无效。');
        if (input.domain === 'targets') {
          const rows = [
            ...authority.state.bots.filter(bot => authority.primary || actor.spaceId === null && bot.id === actor.botId)
              .map(bot => ({ target: 'class', botId: bot.id, name: String(bot.name || bot.id).slice(0, 120) })),
            ...authority.spaces.filter(space => authority.primary || space.id === actor.spaceId).flatMap(space => [
              { target: 'workspace', spaceId: space.id, name: String(space.name).slice(0, 120), leaderBotId: space.leaderBotId },
              ...space.memberBotIds.filter(botId => authority.primary || authority.leader || botId === actor.botId)
                .map(botId => ({ target: 'instance', spaceId: space.id, botId }))
            ])
          ];
          const size = Math.min(limit, 5);
          return { schema: 'openbot.agent-settings-targets/1', total: rows.length, items: rows.slice(offset, offset + size),
            nextOffset: offset + size < rows.length ? offset + size : null };
        }
        const items = SETTINGS_CAPABILITIES.filter(item => (input.domain === undefined || item.domain === input.domain) && (input.actionId === undefined || item.id === input.actionId) &&
          (!query || [item.id, item.title, aliases[item.domain], item.id.startsWith('preferences.') ? Object.keys(PREFS).join(' ') : '',
            item.id.startsWith('class.') || item.id.startsWith('instance.') ? PROFILE_FIELDS.join(' ') : ''].join(' ').toLocaleLowerCase().includes(query))).map(item => {
          let status = 'allowed', reason = '';
          if (!capabilityAvailable(item)) {
            status = 'unsupported'; reason = item.adapter === 'ownerAction' && typeof host.ownerAction?.reason === 'function' ? host.ownerAction.reason(item.id) : '当前宿主没有接入此操作。';
          } else if ((item.access === 'primary' || item.access === 'primary-personal') && !ownerAllowed(actor, authority, item) ||
              item.access === 'leader' && !authority.primary && !authority.leader ||
              item.access === 'private-self' && (actor.spaceId === null || actor.mode !== 'private')) {
            status = 'denied';
            reason = item.access !== 'private-self'
              ? item.access === 'primary-personal' ? '需要符合条件的本机主脑个人会话。' : '当前会话的实际角色不允许此操作。'
              : actor.spaceId === null
              ? '当前是个人 1 对 1 私聊（未处于组织工作空间实例内），没有空间实例级私有记忆/工作文件；并非群聊。'
              : item.id.startsWith('instance-files.')
              ? '当前为群聊会话，实例私有文件仅可在本空间自己的私聊访问。'
              : '当前为群聊会话，实例私有记忆仅可在本空间自己的私聊访问。';
          } else if (item.id.startsWith('class.') && actor.spaceId !== null && !authority.primary) {
            status = 'denied'; reason = '空间会话只能管理实例，不能修改全局类。';
          } else if ((item.id.startsWith('instance.') || item.id.startsWith('workspace.') || item.id === 'shared.bind') &&
              actor.spaceId === null && !authority.primary) {
            status = 'denied'; reason = '此会话没有绑定工作空间。';
          } else if (item.sensitive) {
            status = typeof host.approve === 'function' ? 'requires-user' : 'unsupported';
            reason = typeof host.approve === 'function' ? '需要标准用户授权，批准后仍重新核对范围。' : '需要用户授权，但当前没有授权通道。';
          }
          const definition = settingDefinition(item.id);
          const includeSchema = item.adapter === 'ownerAction' && (input.actionId !== undefined || query || input.domain !== undefined && definition);
          const argsSchema = includeSchema ? (definition ? structuredClone(definition.argsSchema) : host.ownerAction?.describe?.(item.id)) : undefined;
          return { id: item.id, domain: item.domain, operation: item.operation, status, ...(item.title ? { title: item.title } : {}),
            ...(definition?.readback ? { readbackAction: definition.readback } : {}), ...(definition?.note ? { note: definition.note } : {}),
            ...(reason ? { reason } : {}), ...(argsSchema === undefined ? {} : { argsSchema }) };
        });
        return { schema: 'openbot.agent-settings-capabilities/1', actor: { botId: actor.botId, spaceId: actor.spaceId },
          role: authority.primary ? 'primary' : authority.leader ? 'leader' : 'self', total: items.length,
          items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null,
          profileFields: PROFILE_FIELDS.slice(), permissionFields: PERMISSIONS.slice(),
          displayLabels: { globalField: 'botRoleLabels', botField: 'roleLabelOverrides', roles: ROLES.slice(), languages: LANGUAGES.slice(), maxLength: 40, resetValue: null, defaults: structuredClone(DEFAULT_ROLE_LABELS), displayOnly: true },
          rule: 'Bot 类与空间实例独立；组长仅管理本空间实例，管理权限不授予他人的私有记忆。' };
      },
      async settingsRead(input = {}, ctx = {}) {
        object(input, ['target', 'botId', 'spaceId']); return read(actor, input, ctx);
      },
      async settingsUpdate(input, ctx = {}) { return update(actor, input, ctx); },
      async settingsImport(input, ctx = {}) {
        object(input, ['target', 'botId', 'spaceId', 'expectedRevision', 'json', 'url', 'sourceBotId'], ['expectedRevision']);
        check(ctx.signal); const selected = target(actor, input, 'write');
        if (!['class', 'instance'].includes(selected.target)) fail('SETTINGS_INVALID', 'Bot 配置只能导入类或空间实例。');
        const expectedRevision = revision(input.expectedRevision);
        if ((input.json === undefined) === (input.url === undefined)) fail('SETTINGS_INVALID', '请提供 JSON 或 GitHub 地址中的一种。');
        const before = await read(actor, cleanTarget(selected), ctx);
        if (before.revision !== expectedRevision) fail('STALE_REVISION', '导入目标版本已变化。');
        const loaded = await adapter('loadSource')({ ...(input.json === undefined ? {} : { json: boundedData(input.json) }),
          ...(input.url === undefined ? {} : { url: input.url }), ...(input.sourceBotId === undefined ? {} : { botId: id(input.sourceBotId) }), signal: ctx.signal });
        check(ctx.signal); target(actor, input, 'write');
        const after = await read(actor, cleanTarget(selected), ctx);
        if (after.revision !== expectedRevision) fail('STALE_REVISION', '读取来源期间目标配置已变化。');
        await audit(actor, selected, 'import.source', 'inspected', {
          sourceKind: String(loaded?.source?.kind || loaded?.kind || '').slice(0, 40),
          sourceSha256: /^[a-f0-9]{64}$/.test(loaded?.source?.sha256 || '') ? loaded.source.sha256 : null });
        check(ctx.signal); target(actor, input, 'write');
        if (loaded?.kind === 'dsh-index') return { ok: true, applied: false, requiresSelection: true,
          kind: 'dsh-index', indexUrl: String(loaded.indexUrl || ''), source: publicData(loaded.source || {}),
          nextAction: 'plugins.list，然后选择确切包、版本与能力；安装必须经用户授权。' };
        if (!loaded || !loaded.profile || loaded.kind && loaded.kind !== 'bot-settings') fail('SETTINGS_IMPORT_INVALID', '来源未提供可应用的 Bot 配置。');
        const clean = normalizeBotSettings(boundedData(loaded.profile), { partial: true });
        const result = await update(actor, { ...cleanTarget(selected), expectedRevision, patch: clean }, ctx, true);
        return { ...result, source: publicData(loaded.source || {}), ignoredFields: Array.isArray(loaded.ignoredFields) ? loaded.ignoredFields.slice(0, 100).map(String) : [] };
      },
      async settingsPlugins(input, ctx = {}) {
        object(input, ['action', 'target', 'botId', 'spaceId', 'expectedRevision', 'indexUrl', 'packageName', 'version', 'id',
          'capabilities', 'workbench', 'plugins', 'capabilityIds', 'specialization'], ['action']);
        if (!['catalog', 'list', 'inspect', 'configure', 'install'].includes(input.action)) fail('SETTINGS_INVALID', '不支持的插件设置操作。');
        const value = boundedData(input), write = ['configure', 'install'].includes(value.action);
        check(ctx.signal); const selected = target(actor, value, write ? 'write' : 'read');
        if (!['class', 'instance'].includes(selected.target)) fail('SETTINGS_INVALID', '插件只属于 Bot 类或空间实例。');
        const manager = adapter('plugins');
        const method = value.action === 'catalog' ? 'getCatalog' : value.action;
        if (typeof manager[method] !== 'function') fail('SETTINGS_UNAVAILABLE', '此宿主尚未接入插件操作：' + value.action);
        if (write) {
          pluginRevision(value);
          if (value.plugins !== undefined && (!Array.isArray(value.plugins) || value.plugins.some(plugin => !plugin || typeof plugin !== 'object' || Array.isArray(plugin)))) {
            fail('SETTINGS_INVALID', '插件列表项必须是普通对象。');
          }
          if (value.action === 'install' || value.action === 'configure') {
            await approval(actor, selected, 'plugins.' + value.action, {
              indexUrl: value.indexUrl || '', packageName: value.packageName || '', version: value.version || '',
              pluginIds: Array.isArray(value.plugins) ? value.plugins.map(plugin => typeof plugin.id === 'string' ? plugin.id : '').filter(Boolean) : [],
              capabilities: value.capabilities || value.capabilityIds || [] }, ctx);
          }
          await audit(actor, selected, 'plugins.' + value.action, 'intent', { expectedRevision: value.expectedRevision });
        }
        check(ctx.signal); target(actor, value, write ? 'write' : 'read');
        const request = { ...value, ...cleanTarget(selected) }; delete request.action;
        const bound = guardedContext(actor, value, write ? 'write' : 'read', ctx, write);
        bound.assertAuthorized();
        const result = await manager[method](request, bound);
        let revoked = false; try { bound.assertAuthorized(); } catch (_) { revoked = true; }
        if (write) {
          let auditWarning = false; try { await audit(actor, selected, 'plugins.' + value.action, result?.ok === false ? 'rejected' : 'committed'); } catch (_) { auditWarning = true; }
          if (revoked) return { ok: true, committed: result?.ok !== false, accessRevoked: true, readbackRequired: true };
          return { ...publicData(result), ...(auditWarning ? { auditWarning: true } : {}) };
        }
        if (revoked) fail('SETTINGS_SCOPE_DENIED', '读取期间设置权限已变化。');
        return publicData(result);
      },
      async settingsMemory(input, ctx = {}) {
        object(input, ['action', 'query', 'limit', 'text', 'id', 'expectedVersion'], ['action']);
        if (!['read', 'write'].includes(input.action)) fail('SETTINGS_INVALID', '不支持的实例记忆操作。');
        if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 1024 || input.query.includes('\0')) ||
            input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) ||
            input.id !== undefined && !validBotId(input.id) ||
            input.expectedVersion !== undefined && (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) ||
            input.action === 'write' && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 8000 || input.text.includes('\0'))) {
          fail('SETTINGS_INVALID', '实例记忆参数无效或超过长度上限。');
        }
        if (actor.spaceId === null) {
          fail('SETTINGS_SCOPE_DENIED', '当前是个人 1 对 1 私聊（未绑定组织工作空间实例），没有空间实例级私有记忆（并非群聊）；请直接基于当前个人对话或已绑定工程上下文回答。');
        }
        if (actor.mode !== 'private') {
          fail('SETTINGS_SCOPE_DENIED', '当前为群聊会话，实例私有记忆只能在本空间自己的私聊访问。');
        }
        const selected = target(actor, { target: 'instance' }, input.action === 'write' ? 'write' : 'read');
        const args = boundedData(input); delete args.action;
        const name = input.action === 'read' ? 'readMemory' : 'writeMemory';
        if (input.action === 'write') {
          await audit(actor, selected, 'memory.write', 'intent', { fields: Object.keys(args).filter(key => key !== 'text') });
          check(ctx.signal); target(actor, { target: 'instance' }, 'write');
        }
        const result = await adapter(name)({ ...args, botId: actor.botId, spaceId: actor.spaceId, kind: 'bot-space' },
          guardedContext(actor, { target: 'instance' }, input.action === 'write' ? 'write' : 'read', ctx));
        let denied = false; try { check(ctx.signal); target(actor, { target: 'instance' }); } catch (_) { denied = true; }
        if (input.action === 'write') {
          let auditWarning = false;
          try { await audit(actor, selected, 'memory.write', result?.ok === false ? 'rejected' : 'committed'); } catch (_) { auditWarning = true; }
          if (denied) return { ok: result?.ok !== false, committed: result?.ok !== false, accessRevoked: true, readbackRequired: true };
          if (auditWarning) return { ok: result?.ok !== false, result: publicData(result), auditWarning: true };
        } else if (denied) fail('SETTINGS_SCOPE_DENIED', '读取期间实例记忆权限已变化。');
        return publicData(result);
      },
      async settingsShared(input, ctx = {}) {
        object(input, ['action', 'target', 'botId', 'spaceId', 'version', 'expectedRevision', 'knowledge', 'skills',
          'disabledSkillIds', 'kind', 'entryId', 'offset', 'limit'], ['action']);
        const value = boundedData(input), action = value.action;
        if (!['catalog', 'read', 'publish', 'withdraw', 'bind'].includes(action)) fail('SETTINGS_INVALID', '不支持的类共享资料操作。');
        const publish = ['publish', 'withdraw'].includes(action), write = publish || action === 'bind';
        const destination = { target: value.target || (publish ? 'class' : action === 'bind' ? 'instance' : actor.spaceId ? 'instance' : 'class'),
          ...(value.botId === undefined ? {} : { botId: value.botId }), ...(value.spaceId === undefined ? {} : { spaceId: value.spaceId }) };
        check(ctx.signal); const selected = target(actor, destination, write ? 'write' : 'read');
        if (!['class', 'instance'].includes(selected.target) || publish && selected.target !== 'class' || action === 'bind' && selected.target !== 'instance') {
          fail('SETTINGS_INVALID', '发布/撤回属于Bot类，版本绑定属于空间实例。');
        }
        const baseBound = guardedContext(actor, destination, write ? 'write' : 'read', ctx);
        const bound = Object.freeze({ ...baseBound, assertAuthorized() {
          baseBound.assertAuthorized();
          if (publish && !current(actor).primary) fail('SETTINGS_SCOPE_DENIED', '只有当前主脑可以发布或撤回类共享资产。');
        } });
        bound.assertAuthorized();
        const request = { botId: selected.botId };
        const offset = value.offset === undefined ? 0 : revision(value.offset);
        const size = value.limit === undefined ? (value.entryId ? 2000 : 5) : revision(value.limit);
        if (size < 1 || size > (value.entryId ? 2000 : 5)) fail('SETTINGS_INVALID', '共享资料分页无效。');
        const catalog = await adapter('getClassAssets')(request, bound); bound.assertAuthorized();
        if (action === 'catalog') {
          const binding = selected.target === 'instance' ? await adapter('readInstance')(cleanTarget(selected), bound) : null;
          bound.assertAuthorized();
          return { botId: selected.botId, revision: catalog.revision, latestVersion: catalog.latestVersion,
            releases: catalog.releases.slice(offset, offset + size), total: catalog.releases.length,
            nextOffset: offset + size < catalog.releases.length ? offset + size : null,
            ...(binding ? { binding: { ...binding.sharedAssets, instanceRevision: binding.revision } } : {}) };
        }
        if (action === 'read') {
          const binding = value.version === undefined && selected.target === 'instance' ? await adapter('readInstance')(cleanTarget(selected), bound) : null;
          const version = revision(value.version === undefined ? binding?.sharedAssets?.version || 0 : value.version);
          const release = await adapter('readClassAssets')({ ...request, version }, bound); bound.assertAuthorized();
          if (!release) return { botId: selected.botId, version: 0, knowledge: [], skills: [] };
          const kind = value.kind || 'knowledge';
          if (!['knowledge', 'skills'].includes(kind)) fail('SETTINGS_INVALID', '共享资料类型无效。');
          const items = release[kind];
          if (value.entryId !== undefined) {
            const entry = items.find(item => item.id === id(value.entryId));
            if (!entry) fail('SETTINGS_NOT_FOUND', '没有这条共享资料。');
            const content = kind === 'knowledge' ? entry.text : entry.desc;
            return { botId: selected.botId, version, digest: release.digest, kind, id: entry.id,
              name: entry.title || entry.name, content: content.slice(offset, offset + size), totalChars: content.length,
              nextOffset: offset + size < content.length ? offset + size : null };
          }
          return { botId: selected.botId, version, digest: release.digest, kind, total: items.length,
            items: items.slice(offset, offset + size).map(item => ({ id: item.id, name: item.title || item.name })),
            nextOffset: offset + size < items.length ? offset + size : null };
        }
        const expectedRevision = revision(value.expectedRevision);
        let args, method;
        if (publish) {
          if (catalog.revision !== expectedRevision) fail('STALE_REVISION', '类共享目录已更新，请重新读取。');
          args = { ...request, expectedRevision };
          if (action === 'publish') Object.assign(args, normalizeClassAssets({ knowledge: value.knowledge, skills: value.skills }));
          else args.version = revision(value.version);
          await approval(actor, selected, 'shared.' + action, action === 'publish'
            ? { knowledge: args.knowledge, skills: args.skills, audience: '引用此Bot类版本的当前及未来空间实例', contentSha256: digest({ knowledge: args.knowledge, skills: args.skills }) }
            : { version: args.version, audience: '所有仍引用该版本的实例将停止使用；不会自动回退' }, ctx);
          method = action === 'publish' ? 'publishClassAssets' : 'withdrawClassAssets';
        } else {
          args = { ...cleanTarget(selected), expectedRevision, version: revision(value.version), disabledSkillIds: value.disabledSkillIds || [] };
          const before = await adapter('readInstance')(cleanTarget(selected), bound); bound.assertAuthorized();
          if (before.revision !== expectedRevision) fail('STALE_REVISION', '实例已更新，请重新读取后选择共享版本。');
          const release = await adapter('readClassAssets')({ botId: selected.botId, version: args.version }, bound); bound.assertAuthorized();
          if (args.version > 0 && args.version !== (before.sharedAssets?.version || 0)) {
            await approval(actor, selected, 'shared.bind', { previousVersion: before.sharedAssets?.version || 0,
              version: args.version, knowledgeCount: release.knowledge.length, skillCount: release.skills.length,
              audience: '仅更新本实例的共享引用；保留私人设置、文件、记忆与补充技能' }, ctx, false);
          }
          method = 'bindClassAssets';
        }
        await audit(actor, selected, 'shared.' + action, 'intent', { expectedRevision, ...(args.version === undefined ? {} : { version: args.version }) });
        bound.assertAuthorized();
        let result;
        try { result = await adapter(method)(args, bound); }
        catch (error) {
          if (error.committed !== true) throw error;
          result = { committed: true, readbackRequired: true, commitState: error.commitState };
        }
        let revoked = false, auditWarning = false;
        try { bound.assertAuthorized(); } catch (_) { revoked = true; }
        try { await audit(actor, selected, 'shared.' + action, 'committed', { version: result?.version ?? args.version }); } catch (_) { auditWarning = true; }
        return { ok: true, committed: true, ...cleanTarget(selected),
          ...(Number.isSafeInteger(result?.revision) ? { revision: result.revision } : {}),
          ...(Number.isSafeInteger(result?.version) ? { version: result.version } : args.version === undefined ? {} : { version: args.version }),
          ...(revoked ? { accessRevoked: true, readbackRequired: true } : {}), ...(result?.readbackRequired ? { readbackRequired: true } : {}),
          ...(auditWarning ? { auditWarning: true } : {}) };
      },
      async settingsFiles(input, ctx = {}) {
        object(input, ['action', 'name', 'content', 'expectedRevision', 'offset', 'limit'], ['action']);
        const value = boundedData(input), write = ['write', 'remove'].includes(value.action);
        if (!['list', 'read', 'write', 'remove'].includes(value.action)) fail('SETTINGS_INVALID', '不支持的实例文件操作。');
        if (actor.spaceId === null) {
          fail('SETTINGS_SCOPE_DENIED', '当前是个人 1 对 1 私聊（未绑定组织工作空间实例），没有空间实例级工作文件（并非群聊）；如需查看本地工程文件请使用已绑定的工程工作区或本地工具。');
        }
        if (actor.mode !== 'private') {
          fail('SETTINGS_SCOPE_DENIED', '当前为群聊会话，实例文件仅可在本空间自己的私聊访问，管理配置不授予读取成员私有文件的权限。');
        }
        const selected = target(actor, { target: 'instance' }, write ? 'write' : 'read');
        const bound = guardedContext(actor, { target: 'instance' }, write ? 'write' : 'read', ctx);
        if (value.action !== 'list' && (typeof value.name !== 'string' || !value.name || value.name.length > 120)) fail('SETTINGS_INVALID', '请提供有效文件名。');
        if (write) revision(value.expectedRevision);
        if (value.action === 'write' && typeof value.content !== 'string') fail('SETTINGS_INVALID', '请提供UTF8文本内容。');
        if (write) await audit(actor, selected, 'instance-files.' + value.action, 'intent', { name: value.name, expectedRevision: value.expectedRevision });
        bound.assertAuthorized();
        let result;
        try { result = await adapter('instanceFiles')({ action: value.action, botId: actor.botId, spaceId: actor.spaceId,
          ...Object.fromEntries(['name', 'content', 'expectedRevision'].filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) }, bound); }
        catch (error) {
          if (!write || error.committed !== true) throw error;
          result = { committed: true, readbackRequired: true };
        }
        let revoked = false; try { bound.assertAuthorized(); } catch (_) { revoked = true; }
        if (write) {
          let auditWarning = false; try { await audit(actor, selected, 'instance-files.' + value.action, 'committed', { name: value.name }); } catch (_) { auditWarning = true; }
          return { ok: true, committed: true, ...(revoked ? { readbackRequired: true, accessRevoked: true } : {}),
            ...(auditWarning ? { auditWarning: true } : {}), ...(!revoked ? publicData(Object.fromEntries(
              ['name', 'revision', 'bytes', 'sha256', 'removed', 'readbackRequired'].filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]]))) : {}) };
        }
        if (revoked) fail('SETTINGS_SCOPE_DENIED', '读取期间实例文件权限已变化。');
        const offset = value.offset === undefined ? 0 : revision(value.offset), size = value.limit === undefined ? (value.action === 'read' ? 2000 : 5) : revision(value.limit);
        if (size < 1 || size > (value.action === 'read' ? 2000 : 5)) fail('SETTINGS_INVALID', '文件分页无效。');
        if (value.action === 'read') return { name: result.name, revision: result.revision, bytes: result.bytes, sha256: result.sha256,
          content: result.content.slice(offset, offset + size), totalChars: result.content.length,
          nextOffset: offset + size < result.content.length ? offset + size : null };
        const rows = [...result.files.map(file => ({ ...file, deleted: false })), ...(result.tombstones || []).map(file => ({ ...file, deleted: true }))];
        return { revision: result.revision, files: publicData(rows.slice(offset, offset + size)), total: rows.length,
          nextOffset: offset + size < rows.length ? offset + size : null };
      },
      async settingsAction(input, ctx = {}) {
        object(input, ['actionId', 'args'], ['actionId']);
        const entry = CAPABILITIES.get(input.actionId);
        if (!entry || entry.adapter !== 'ownerAction') fail('SETTINGS_INVALID', '未知的设置操作，不能直接调用 IPC。');
        check(ctx.signal); const authority = current(actor);
        if (!ownerAllowed(actor, authority, entry)) fail('SETTINGS_SCOPE_DENIED', '当前会话无权执行此设置操作。');
        if (!ownerSupported(entry.id)) fail('SETTINGS_UNAVAILABLE', '此宿主尚未接入操作：' + entry.id);
        const definition = settingDefinition(entry.id);
        const args = boundedData(definition ? (input.args === undefined ? {} : input.args) : (input.args || {}));
        if (definition) validateSettingArgs(definition, args);
        const selected = { target: 'preferences', botId: null, spaceId: null, ...authority };
        if (entry.sensitive) await approval(actor, selected, entry.id, { fields: Object.keys(args), arguments: publicData(args), payloadSha256: digest(args) }, ctx);
        await audit(actor, selected, entry.id, 'intent', { fields: Object.keys(args) });
        const bound = Object.freeze({ ...ctx, actor,
          assertAuthorized() { checkEffect(ctx); if (!ownerAllowed(actor, current(actor), entry)) fail('SETTINGS_SCOPE_DENIED', '主脑身份已变化。'); return true; } });
        bound.assertAuthorized();
        const result = await host.ownerAction(entry.id, args, bound);
        const phase = result?.cancelled === true ? 'cancelled' : result?.ok === false ? 'rejected' : 'completed';
        let auditWarning = false; try { await audit(actor, selected, entry.id, phase); } catch (_) { auditWarning = true; }
        let revoked = false; try { bound.assertAuthorized(); } catch (_) { revoked = true; }
        if (entry.operation === 'read' && revoked) fail('SETTINGS_SCOPE_DENIED', '读取期间主脑身份已变化。');
        if (revoked) {
          if (result?.cancelled === true) return { ok: result.ok !== false, committed: false, cancelled: true, accessRevoked: true };
          const committed = definition?.delegate === 'workspace-execution' ? result?.state === 'committed' : result?.ok !== false;
          return { ok: committed, committed, accessRevoked: true, readbackRequired: true };
        }
        const clean = publicData(result);
        return auditWarning ? { ok: result?.ok !== false, result: clean, auditWarning: true } : clean;
      }
    });
  }
  return Object.freeze({ depsFor });
}

module.exports = { createAgentSettingsService, SETTINGS_CAPABILITIES, LIMITS, ASSERT_MODEL_LEASE };
