'use strict';
const { normalizeRoleLabels } = require('./bot-role-labels');
const { validTags, mode: botMode, normalizeHiddenBotIds } = require('./bot-scope');

// Configuration migration is deliberately separate from the legacy Fleet
// archive: no history, learned memory, file descriptors or execution authority.
const { exportBot } = require('./fleet');
const { effectiveBotPermissions } = require('./bot-permissions');
const { sanitizeHost } = require('./bot-directory-context');
const { validatePortableProfile } = require('./agent-workspace-portable');
const { normalizeSidebarPreferences } = require('./sidebar-preferences');

const SCHEMA = 'openbot.meta-profile/1';
const MAX_BOTS = 500;
const MAX_PROFILES = 50;
const MAX_SKILLS = 30;
const MAX_SHARED_SKILLS = 100;
const DENIED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const PREF_DEFAULTS = Object.freeze({ orgMinimal: false, showProgress: true,
  showToolDetails: false, showBotInteractions: true, chatHistorySide: 'left',
  companionMode: 'natural', configOpen: true, view: 'chat', boardLayout: 'grid',
  workspacePerspectiveExperiment: false });
const PREF_ENUMS = { chatHistorySide: ['left', 'right'], companionMode: ['quiet', 'natural', 'lively'],
  view: ['chat', 'space', 'board'], boardLayout: ['grid', 'stack'] };
const BOT_FIELDS = ['id', 'name', 'title', 'section', 'avatar', 'color', 'persona', 'model',
  'providerId', 'harness', 'temperature', 'skills', 'agent', 'toolsEnabled', 'containerEnabled',
  'channels', 'bindingHint', 'originHost', 'agentWorkspaceProfile', 'tags', 'roleLabelOverrides'];

const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const own = (value, key) => Object.hasOwn(value, key);
const clone = value => JSON.parse(JSON.stringify(value));
function fail(message, code = 'INVALID_META_PROFILE') { throw Object.assign(new Error(message), { code }); }
function object(value, allowed, label) {
  if (!plain(value)) fail(label + ' 必须是对象');
  if (allowed && Object.keys(value).some(key => !allowed.includes(key))) fail(label + ' 含有不支持的字段');
}
function text(value, cap, label, required = false) {
  if (typeof value !== 'string' || value.length > cap || (required && !value.trim())) fail(label + ' 格式或长度无效');
  return value;
}
function id(value, cap, label) {
  if (typeof value !== 'string' || !new RegExp('^[A-Za-z0-9][A-Za-z0-9_-]{0,' + (cap - 1) + '}$').test(value) || DENIED_IDS.has(value)) fail(label + ' ID 无效');
  return value;
}
function array(value, cap, label) {
  if (!Array.isArray(value) || value.length > cap) fail(label + ' 数量无效（最多 ' + cap + '）', 'META_PROFILE_LIMIT');
}
function bool(value, label) { if (typeof value !== 'boolean') fail(label + ' 必须为布尔值'); }
function unique(items, label) { if (new Set(items).size !== items.length) fail(label + ' ID 重复'); }
function baseUrl(value) {
  text(value, 2048, 'API Base URL');
  if (value === '') return ''; // A missing source reference remains visibly unconfigured.
  let url;
  try { url = new URL(value); } catch (_) { fail('API Base URL 无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('API Base URL 不能包含账号、查询参数或片段');
  return value.trim().replace(/\/+$/, '');
}
function skill(value) {
  object(value, ['id', 'name', 'desc'], '技能');
  id(value.id, 80, '技能'); text(value.name, 40, '技能名称', true); text(value.desc, 600, '技能说明');
}
function skills(value, cap) {
  array(value, cap, '技能'); value.forEach(skill); unique(value.map(item => item.id), '技能');
}
function preferences(value) {
  object(value, [...Object.keys(PREF_DEFAULTS), 'hiddenBotIds', 'sidebarViews', 'sidebarSwitchStyle', 'sidebarNavigationMode', 'botRoleLabels'], '显示偏好');
  for (const key of Object.keys(PREF_DEFAULTS)) {
    if (PREF_ENUMS[key]) {
      if (!PREF_ENUMS[key].includes(value[key])) fail('显示偏好无效');
    } else bool(value[key], '显示偏好');
  }
  // Optional additions keep existing openbot.meta-profile/1 archives valid.
  try { normalizeSidebarPreferences(value, { partial: true }); if (own(value,'botRoleLabels')) normalizeRoleLabels(value.botRoleLabels); }
  catch (error) { fail(error.message); }
  if (own(value, 'hiddenBotIds')) {
    array(value.hiddenBotIds, MAX_BOTS, '隐藏 Bot');
    if (Object.keys(value.hiddenBotIds).length !== value.hiddenBotIds.length) fail('隐藏 Bot 列表无效');
    for (const hiddenId of value.hiddenBotIds) id(hiddenId, 80, '隐藏 Bot');
    unique(value.hiddenBotIds, '隐藏 Bot');
  }
}
function binding(value) {
  object(value, ['executionLocation', 'nodeHostId'], '来源执行绑定');
  if (!['local', 'node', 'remote', 'unknown'].includes(value.executionLocation)) fail('来源执行位置无效');
  if (value.nodeHostId !== null) {
    text(value.nodeHostId, 160, '来源宿主');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value.nodeHostId) || DENIED_IDS.has(value.nodeHostId)) fail('来源宿主 ID 无效');
  }
}
function origin(value) {
  object(value, ['runtimeId', 'hostId', 'displayName', 'executionLocation', 'connection', 'platform', 'os'], '已报告来源');
  const sanitized = sanitizeHost(value);
  if (Object.keys(sanitized).some(key => value[key] !== sanitized[key])) fail('已报告来源格式无效');
}
function bot(value) {
  object(value, BOT_FIELDS, 'Bot');
  if (own(value,'roleLabelOverrides')) normalizeRoleLabels(value.roleLabelOverrides);
  id(value.id, 80, 'Bot'); text(value.name, 40, 'Bot 名称', true);
  if (own(value, 'tags') && !validTags(value.tags)) fail('Bot 标签无效；空间成员关系不能作为普通标签导入');
  for (const key of ['title', 'section']) if (own(value, key)) text(value[key], 80, 'Bot 身份');
  if (own(value, 'avatar') && (typeof value.avatar !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value.avatar))) fail('Bot 头像无效');
  text(value.color, 20, 'Bot 颜色'); text(value.persona, 8000, 'Bot 人设'); text(value.model, 160, 'Bot 模型');
  id(value.providerId, 64, 'Bot API 配置');
  id(value.harness, 80, 'Harness');
  if (typeof value.temperature !== 'number' || !Number.isFinite(value.temperature) || value.temperature < 0 || value.temperature > 2) fail('Bot 温度必须在 0–2 之间');
  skills(value.skills, MAX_SKILLS);
  if (value.agent !== null) {
    object(value.agent, ['id', 'name', 'transport', 'model'], '执行 Agent');
    id(value.agent.id, 80, '执行 Agent'); text(value.agent.name, 60, '执行 Agent 名称');
    if (!['cli', 'acp', 'appserver', 'agui'].includes(value.agent.transport)) fail('执行 Agent 协议无效');
    if (own(value.agent, 'model') && (typeof value.agent.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value.agent.model))) fail('执行 Agent 模型无效');
  }
  bool(value.toolsEnabled, '屏幕权限'); bool(value.containerEnabled, '容器权限');
  if (own(value, 'agentWorkspaceProfile')) {
    validatePortableProfile(value.agentWorkspaceProfile);
    if (!value.agent || value.agent.id !== value.agentWorkspaceProfile.agentId || value.agent.transport !== (value.agentWorkspaceProfile.transport || 'cli') || value.toolsEnabled ||
      (value.agent.model || null) !== value.agentWorkspaceProfile.model) {
      fail('智能体工作空间期望配置与执行器不一致');
    }
  }
  array(value.channels, 30, '渠道'); value.channels.forEach(channel => id(channel, 64, '渠道')); unique(value.channels, '渠道');
  if (own(value, 'bindingHint')) binding(value.bindingHint);
  if (own(value, 'originHost')) origin(value.originHost);
}
function checkProfile(profile) {
  object(profile, ['schema', 'app', 'appVersion', 'exportedAt', 'mode', 'source', 'primaryBotId',
    'activeProfileId', 'bots', 'profiles', 'preferences', 'shared'], 'Meta Profile');
  if (profile.schema !== SCHEMA) fail('不支持的 Meta Profile 版本', 'UNSUPPORTED_META_PROFILE_SCHEMA');
  if (profile.app !== 'OpenBot' || profile.mode !== 'config') fail('Meta Profile 必须为 OpenBot 配置迁移格式');
  text(profile.appVersion, 40, '应用版本');
  if (!Number.isSafeInteger(profile.exportedAt) || profile.exportedAt < 0) fail('导出时间无效');
  object(profile.source, ['platform', 'arch', 'device'], '导出设备');
  for (const key of ['platform', 'arch']) {
    text(profile.source[key], 32, '导出设备');
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(profile.source[key])) fail('导出设备标识无效');
  }
  text(profile.source.device, 80, '设备名称');
  array(profile.bots, MAX_BOTS, 'Bot'); profile.bots.forEach(bot); unique(profile.bots.map(item => item.id), 'Bot');
  array(profile.profiles, MAX_PROFILES, 'API 配置');
  profile.profiles.forEach(value => {
    object(value, ['id', 'name', 'baseUrl', 'model'], 'API 配置');
    id(value.id, 64, 'API 配置'); text(value.name, 80, 'API 配置名称', true); baseUrl(value.baseUrl); text(value.model, 160, 'API 模型');
  });
  unique(profile.profiles.map(item => item.id), 'API 配置');
  const providers = new Set(profile.profiles.map(item => item.id));
  if (profile.bots.some(value => !providers.has(value.providerId))) fail('Bot 引用的 API 配置缺失');
  if (profile.activeProfileId !== null && !providers.has(profile.activeProfileId)) fail('默认 API 配置缺失');
  if (profile.primaryBotId !== null && !profile.bots.some(value => value.id === profile.primaryBotId)) fail('主 Bot 身份无效');
  preferences(profile.preferences);
  if (profile.preferences.hiddenBotIds && profile.preferences.hiddenBotIds.some(hiddenId =>
    hiddenId === profile.primaryBotId || !profile.bots.some(value => value.id === hiddenId))) fail('隐藏 Bot 引用无效');
  object(profile.shared, ['skills'], '共享配置'); skills(profile.shared.skills, MAX_SHARED_SKILLS);
}

function validateProfile(profile) {
  try { checkProfile(profile); return { ok: true }; }
  catch (error) { return { ok: false, code: error.code || 'INVALID_META_PROFILE', message: error.message }; }
}

function sourceSkills(value, cap) {
  const raw = value === undefined ? [] : value;
  array(raw, cap, '技能');
  const result = raw.map((item, index) => {
    object(item, null, '技能');
    return { id: own(item, 'id') ? item.id : 'skill_' + (index + 1), name: item.name, desc: own(item, 'desc') ? item.desc : '' };
  });
  skills(result, cap); return result;
}
function sourcePreferences(state) {
  const result = {};
  for (const [key, fallback] of Object.entries(PREF_DEFAULTS)) result[key] = own(state, key) ? state[key] : fallback;
  Object.assign(result, normalizeSidebarPreferences(state));
  if (own(state,'botRoleLabels')) result.botRoleLabels = normalizeRoleLabels(state.botRoleLabels);
  result.orgMinimal = botMode(state) === 'jarvis';
  const hiddenBotIds = normalizeHiddenBotIds(state);
  if (hiddenBotIds.length) result.hiddenBotIds = hiddenBotIds;
  preferences(result); return result;
}
function uniqueId(base, taken, cap) {
  if (!taken.has(base)) return base;
  for (let i = 2; i <= taken.size + 2; i += 1) {
    const suffix = '-' + i, next = base.slice(0, cap - suffix.length) + suffix;
    if (!taken.has(next)) return next;
  }
  fail('无法分配迁移 ID');
}
function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; i <= taken.size + 2; i += 1) {
    const suffix = ' ' + i, next = base.slice(0, Math.min(36, 40 - suffix.length)) + suffix;
    if (!taken.has(next)) return next;
  }
  fail('无法分配迁移名称');
}

function exportProfile(state, configData, opts = {}) {
  object(state, null, '本机状态'); object(configData, null, 'API 配置'); object(opts, null, '导出选项');
  array(state.bots, MAX_BOTS, 'Bot');
  const rawProfiles = own(configData, 'profiles') ? configData.profiles : [];
  array(rawProfiles, MAX_PROFILES, 'API 配置');
  const profiles = rawProfiles.map(value => {
    object(value, null, 'API 配置');
    return { id: value.id, name: own(value, 'name') ? value.name : value.id,
      baseUrl: baseUrl(own(value, 'baseUrl') ? value.baseUrl : ''), model: own(value, 'model') ? value.model : '' };
  });
  const profileIds = new Set(profiles.map(value => value.id));
  unique([...profiles.map(value => value.id)], 'API 配置');
  let active = configData.activeProfileId === undefined || configData.activeProfileId === '' ? null : configData.activeProfileId, legacyId = null;
  if (active !== null) id(active, 64, '默认 API 配置');
  function requireProfile(ref) {
    id(ref, 64, 'API 配置');
    if (!profileIds.has(ref)) {
      profiles.push({ id: ref, name: ref, baseUrl: '', model: '' }); profileIds.add(ref);
    }
    return ref;
  }
  if (active) requireProfile(active);
  function defaultProfile() {
    if (active) return active;
    if (!legacyId) {
      legacyId = uniqueId('legacy-default', profileIds, 64);
      const safeDefault = opts.defaultProvider || {};
      object(safeDefault, null, '默认 API');
      profiles.push({ id: legacyId, name: '默认 API', baseUrl: baseUrl(own(safeDefault, 'baseUrl') ? safeDefault.baseUrl : ''), model: own(safeDefault, 'model') ? safeDefault.model : '' });
      profileIds.add(legacyId);
    }
    return legacyId;
  }
  const bots = state.bots.map(raw => {
    object(raw, null, 'Bot');
    if (raw.channels !== undefined) object(raw.channels, null, '渠道');
    if (raw.agent != null) object(raw.agent, null, '执行 Agent');
    const selected = { id: raw.id, name: own(raw, 'name') ? raw.name : raw.id,
      color: own(raw, 'color') ? raw.color : '', persona: own(raw, 'persona') ? raw.persona : '',
      model: own(raw, 'model') ? raw.model : '',
      providerId: raw.providerId === undefined || raw.providerId === '' ? defaultProfile() : requireProfile(raw.providerId),
      harness: raw.harness || opts.defaultHarness || 'dsh', temperature: own(raw, 'temperature') ? raw.temperature : 0.7,
      skills: sourceSkills(raw.skills, MAX_SKILLS), agent: raw.agent == null ? null : {
        id: raw.agent.id, name: own(raw.agent, 'name') ? raw.agent.name : '', transport: raw.agent.transport,
        ...(own(raw.agent, 'model') && raw.agent.model !== '' && raw.agent.model !== null && raw.agent.model !== undefined ? { model: raw.agent.model } : {}) },
      toolsEnabled: own(raw, 'toolsEnabled') ? raw.toolsEnabled : false,
      containerEnabled: own(raw, 'containerEnabled') ? raw.containerEnabled : false,
      channels: raw.channels === undefined ? [] : Object.keys(raw.channels) };
    for (const key of ['title', 'section', 'avatar', 'tags', 'roleLabelOverrides']) if (own(raw, key)) selected[key] = raw[key];
    if (own(raw, 'executionLocation') || own(raw, 'nodeHostId')) selected.bindingHint = {
      executionLocation: raw.executionLocation || 'unknown', nodeHostId: raw.nodeHostId || null };
    if (own(raw, 'originHost')) selected.originHost = sanitizeHost(raw.originHost);
    if (own(raw, 'agentWorkspaceProfile')) selected.agentWorkspaceProfile = validatePortableProfile(raw.agentWorkspaceProfile);
    bot(selected); // Check first: legacy sanitization must not silently truncate.
    const cleaned = exportBot({ ...selected, channels: {}, files: [], memory: {}, messages: [] }, 'config');
    const result = {};
    for (const key of BOT_FIELDS) if (own(selected, key)) result[key] = own(cleaned, key) ? cleaned[key] : selected[key];
    result.model = selected.model; result.channels = selected.channels; result.agent = selected.agent;
    return result;
  });
  const result = { schema: SCHEMA, app: 'OpenBot', appVersion: opts.appVersion === undefined ? '' : opts.appVersion,
    exportedAt: Date.now(), mode: 'config', source: { platform: opts.platform === undefined ? 'unknown' : opts.platform,
      arch: opts.arch === undefined ? 'unknown' : opts.arch, device: opts.device === undefined ? '' : opts.device },
    primaryBotId: state.primaryBotId === undefined || state.primaryBotId === '' ? null : state.primaryBotId,
    activeProfileId: active || legacyId, bots, profiles, preferences: sourcePreferences(state),
    shared: { skills: sourceSkills(state.shared && state.shared.skills, MAX_SHARED_SKILLS) } };
  checkProfile(result);
  return result;
}

function codexExecutorBotIds(bots, primaryId) {
  return bots.filter(bot => bot.id !== primaryId && bot.agent?.id === 'codex').map(bot => bot.id);
}

function planImport(profile, currentState, currentConfigData, opts = {}) {
  try {
    checkProfile(profile);
    object(currentState, null, '本机状态'); object(currentConfigData, null, '本机 API 配置'); object(opts, null, '导入选项');
    array(currentState.bots, MAX_BOTS, '本机 Bot');
    const localProfiles = currentConfigData.profiles === undefined ? [] : currentConfigData.profiles;
    array(localProfiles, MAX_PROFILES, '本机 API 配置');
    if (currentState.bots.length + profile.bots.length > MAX_BOTS || localProfiles.length + profile.profiles.length > MAX_PROFILES) fail('迁移后超出 Bot 或 API 配置数量上限', 'META_PROFILE_LIMIT');
    for (const key of ['useImportedPrimary', 'applyPreferences', 'applyImportedVisibility']) if (own(opts, key)) bool(opts[key], '导入选项');
    const reserved = opts.reservedBotIds === undefined ? [] : opts.reservedBotIds;
    array(reserved, 100000, '保留 Bot ID'); reserved.forEach(value => id(value, 80, '保留 Bot'));
    currentState.bots.forEach(value => { object(value, null, '本机 Bot'); id(value.id, 80, '本机 Bot'); });
    unique(currentState.bots.map(value => value.id), '本机 Bot');
    localProfiles.forEach(value => { object(value, null, '本机 API 配置'); id(value.id, 64, '本机 API 配置'); });
    unique(localProfiles.map(value => value.id), '本机 API 配置');
    const state = clone(currentState), configData = clone(currentConfigData);
    const receivingHiddenBotIds = normalizeHiddenBotIds(currentState);
    configData.profiles = clone(localProfiles);
    const botIds = new Set([...state.bots.map(value => value.id), ...reserved]);
    const names = new Set(state.bots.map(value => value.name));
    // Reserve dangling references too. Importing a previously missing API ID
    // must not change the behavior of an existing Bot or active configuration.
    const providerIds = new Set([...localProfiles.map(value => value.id),
      ...currentState.bots.map(value => value.providerId).filter(value => typeof value === 'string' && value),
      ...(typeof currentConfigData.activeProfileId === 'string' && currentConfigData.activeProfileId ? [currentConfigData.activeProfileId] : [])]);
    const botIdMap = {}, providerIdMap = {};
    const report = { counts: { bots: profile.bots.length, profiles: profile.profiles.length,
      sharedSkills: profile.shared.skills.length, screenEnabled: 0, containerEnabled: 0 }, added: [],
      botIdMap, providerIdMap, sourcePrimaryBotId: profile.primaryBotId, importedPrimaryBotId: null,
      primaryChanged: false, credentialsRequired: [], unresolvedProviders: [], harnessesRequired: [],
      agentsRequired: [], bindingHints: [], channelTypes: [], preferencesApplied: opts.applyPreferences !== false,
      needsSetup: true, sharedSkillIdMap: {} };
    for (const value of profile.profiles) {
      const mapped = uniqueId(value.id, providerIds, 64); providerIds.add(mapped); providerIdMap[value.id] = mapped;
      const imported = { ...clone(value), id: mapped, baseUrl: baseUrl(value.baseUrl), apiKey: '' };
      configData.profiles.push(imported); report.credentialsRequired.push({ id: mapped, name: imported.name });
      if (!value.baseUrl) report.unresolvedProviders.push({ sourceId: value.id, id: mapped });
    }
    for (const value of profile.bots) {
      const mapped = uniqueId(value.id, botIds, 80); botIds.add(mapped); botIdMap[value.id] = mapped;
      const imported = clone(value);
      delete imported.bindingHint;
      if (value.agentWorkspaceProfile) imported.agentWorkspaceNeedsSetup = true;
      imported.id = mapped; imported.name = uniqueName(value.name, names); names.add(imported.name);
      imported.providerId = providerIdMap[value.providerId];
      imported.executionLocation = 'local'; imported.nodeHostId = '';
      imported.channels = Object.fromEntries(value.channels.map(channel => [channel, { connected: false }]));
      imported.supervisionEnabled = false; imported.permissionRevision = 0; imported.messages = []; imported.files = [];
      imported.memory = { profile: '', journal: [] }; imported.summary = null;
      imported.createdAt = Date.now();
      state.bots.push(imported); report.added.push({ sourceId: value.id, id: mapped, name: imported.name });
      if (value.bindingHint) report.bindingHints.push({ sourceBotId: value.id, botId: mapped, ...clone(value.bindingHint), active: false });
      for (const channel of value.channels) if (!report.channelTypes.includes(channel)) report.channelTypes.push(channel);
      if (value.harness && !report.harnessesRequired.some(item => item.id === value.harness)) report.harnessesRequired.push({ id: value.harness, known: ['dsh', 'pi', 'legacy'].includes(value.harness) });
      if (value.agent && !report.agentsRequired.some(item => item.id === value.agent.id && item.transport === value.agent.transport)) report.agentsRequired.push({ id: value.agent.id, transport: value.agent.transport });
    }
    if (profile.bots.some(value => value.agentWorkspaceProfile)) {
      state.agentWorkspaceRevision = (Number.isSafeInteger(currentState.agentWorkspaceRevision) && currentState.agentWorkspaceRevision >= 0 ? currentState.agentWorkspaceRevision : 0) + 1;
    }
    if (!state.shared) state.shared = { skills: [], files: [] };
    if (!Array.isArray(state.shared.skills)) state.shared.skills = [];
    const sharedIds = new Set(state.shared.skills.map(value => value && value.id));
    if (state.shared.skills.length + profile.shared.skills.length > MAX_SHARED_SKILLS) fail('迁移后共享技能超出数量上限', 'META_PROFILE_LIMIT');
    for (const value of profile.shared.skills) {
      const mapped = uniqueId(value.id, sharedIds, 80); sharedIds.add(mapped); report.sharedSkillIdMap[value.id] = mapped;
      state.shared.skills.push({ ...clone(value), id: mapped });
    }
    report.importedPrimaryBotId = profile.primaryBotId === null ? null : botIdMap[profile.primaryBotId];
    if (opts.useImportedPrimary !== false && report.importedPrimaryBotId !== null) {
      state.primaryBotId = report.importedPrimaryBotId; state.activeId = report.importedPrimaryBotId;
      report.primaryChanged = currentState.primaryBotId !== state.primaryBotId;
    }
    // The existing renderer/restart normalization otherwise chooses the first
    // Bot, which would silently grant primary capabilities after this import.
    if (state.bots.length && !state.bots.some(value => value.id === state.primaryBotId)) {
      fail('请明确选择主 Bot：使用配置中的主 Bot，或先在本机指定主 Bot 后再导入', 'META_PROFILE_PRIMARY_REQUIRED');
    }
    if (opts.applyPreferences !== false) {
      const importedPreferences = clone(profile.preferences);
      delete importedPreferences.hiddenBotIds;
      Object.assign(state, importedPreferences);
      // Old archives omit these fields: retain the receiving device's choice,
      // or establish defaults for a fresh profile. New archives round-trip it.
      Object.assign(state, normalizeSidebarPreferences(state));
      state.botMode = profile.preferences.orgMinimal ? 'jarvis' : 'all';
      state.activeSpaceId = ''; // Organization membership is not part of this portable format.
    }
    const requestedHidden = opts.applyPreferences !== false || opts.applyImportedVisibility === true
      ? profile.preferences.hiddenBotIds || [] : [];
    const codexDefaults = codexExecutorBotIds(profile.bots, null);
    const importedHidden = [...new Set([...requestedHidden, ...codexDefaults].map(id => botIdMap[id]))]
      .filter(id => id !== state.primaryBotId);
    state.hiddenBotIds = normalizeHiddenBotIds({ ...state, hiddenBotIds: [...receivingHiddenBotIds, ...importedHidden] });
    if (importedHidden.length) report.importedHiddenBotIds = importedHidden;
    if (!currentState.bots.length && profile.activeProfileId) configData.activeProfileId = providerIdMap[profile.activeProfileId];
    for (const value of report.added) {
      const permissions = effectiveBotPermissions(state, value.id);
      if (permissions.screen) report.counts.screenEnabled++;
      if (permissions.container) report.counts.containerEnabled++;
    }
    report.needsSetup = !!(report.credentialsRequired.length || report.agentsRequired.length || report.bindingHints.some(value => value.executionLocation !== 'local') || report.harnessesRequired.some(value => !value.known) || report.channelTypes.length);
    return { ok: true, state, configData, report };
  } catch (error) { return { ok: false, code: error.code || 'INVALID_META_PROFILE', message: error.message }; }
}

module.exports = { SCHEMA, MAX_BOTS, MAX_PROFILES, MAX_SKILLS, MAX_SHARED_SKILLS, exportProfile, validateProfile, planImport, codexExecutorBotIds };
