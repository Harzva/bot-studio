'use strict';

const meta = require('./meta-profile');
const { normalizeProfile, LIMITS: WORKSPACE_LIMITS } = require('./workspace-meta-profile');
const { normalizeBotSettings, snapshotBotSettings, LIMITS: INSTANCE_LIMITS } = require('./workspace-bot-instance');
const { normalizeRoleLabels } = require('./bot-role-labels');
const { normalizeTags } = require('./bot-scope');
const { redactSecrets } = require('./agent-memory-migration');
const { hash } = require('./workspace-plan-files');

const SCHEMA = 'botstudio.profile-package/1';
const MARKET_DRAFT_SCHEMA = 'botstudio.profile-market-draft/1';
const MAX_SPACES = 100;
const MAX_REQUIREMENTS = 1000;
const HARNESS = new Set(['dsh', 'pi', 'legacy']);
const PATCH_FIELDS = ['name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section',
  'tags', 'skills', 'model', 'providerId', 'temperature', 'harness', 'roleLabelOverrides'];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const DEPENDENCY_ID = /^[A-Za-z0-9@][A-Za-z0-9._:@/-]{0,159}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const isId = value => typeof value === 'string' && ID.test(value) && !RESERVED.has(value);
const dependencyId = value => typeof value === 'string' && DEPENDENCY_ID.test(value) && !RESERVED.has(value);

function invalid(message, code = 'INVALID_PROFILE_PACKAGE') {
  throw Object.assign(new Error(message), { code });
}

function checkObject(value, allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !allowed.includes(key))) {
    invalid('Profile 含有无法识别的配置字段。');
  }
}

function ids(value, limit) {
  if (!Array.isArray(value) || value.length > limit || value.some(id => !isId(id)) || new Set(value).size !== value.length) {
    invalid('Profile 的选择或引用无效。');
  }
  return value;
}

function cleanText(value, limit) {
  const stripped = (typeof value === 'string' ? value : '').replace(/[\u0000\u202a-\u202e\u2066-\u2069]/g, '');
  return redactSecrets(stripped).text
    .replace(/(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)[^\r\n\t"'<>|`，。；]*/gi, '[本机路径]')
    .slice(0, limit);
}

function cleanSkills(value = [], cap = meta.MAX_SKILLS, { name = 40, description = 600 } = {}) {
  if (value.length > cap) invalid('所选配置的技能数量超过便携格式上限。');
  const seen = new Set();
  return value.map((skill, index) => {
    const cleanName = cleanText(skill.name, name).trim() || '技能';
    const rawId = skill.id;
    let skillId = isId(rawId) && !seen.has(rawId) ? rawId : '';
    if (!skillId) {
      const fallback = rawId == null ? 'skill_' + (index + 1) : '';
      if (fallback && isId(fallback) && !seen.has(fallback)) {
        skillId = fallback;
      } else {
        for (let attempt = 0; !skillId || seen.has(skillId); attempt++) {
          skillId = 'skill_' + hash([String(rawId ?? ''), cleanName, index, attempt]).slice(0, 16);
        }
      }
    }
    seen.add(skillId);
    return {
      id: skillId,
      name: cleanName,
      desc: cleanText(skill.desc, description)
    };
  });
}

function cleanRoleLabels(value) {
  return Object.fromEntries(Object.entries(normalizeRoleLabels(value)).map(([role, labels]) => [
    role, Object.fromEntries(Object.entries(labels).map(([lang, label]) => [lang, cleanText(label, 40).trim() || 'Bot']))
  ]));
}

function cleanTags(value) {
  return normalizeTags(normalizeTags(value).map(({ type, label }) => ({ type, label: cleanText(label, 40) })));
}

function cleanWorkspaceProfile(value) {
  const profile = normalizeProfile(value);
  const { name, goal, instructions, dataRequirements, validation, roleInstructions } = WORKSPACE_LIMITS;
  return normalizeProfile({
    ...profile, name: cleanText(profile.name, name).trim() || '工作空间',
    goal: cleanText(profile.goal, goal), instructions: cleanText(profile.instructions, instructions),
    dataRequirements: cleanText(profile.dataRequirements, dataRequirements), validation: cleanText(profile.validation, validation),
    roles: profile.roles.map(role => ({ id: role.id, name: cleanText(role.name, name).trim() || '角色',
      instructions: cleanText(role.instructions, roleInstructions) }))
  });
}

function normalizeSelection(input) {
  checkObject(input, ['scope', 'spaceIds', 'botIds', 'excludedBotIds']);
  if (input.scope !== 'vault' && input.scope !== 'custom') invalid('请选择全库或自定义范围。');
  const { spaceIds = [], botIds = [], excludedBotIds = [] } = input;
  const selection = { scope: input.scope,
    spaceIds: ids(spaceIds, MAX_SPACES), botIds: ids(botIds, meta.MAX_BOTS),
    excludedBotIds: ids(excludedBotIds, meta.MAX_BOTS) };
  if (selection.scope === 'vault' && Object.values(selection).slice(1).some(value => value.length)) {
    invalid('整库范围不能附带单独的选择。');
  }
  if (selection.botIds.some(id => selection.excludedBotIds.includes(id))) invalid('一个 Bot 不能同时选择和排除。');
  return selection;
}

function catalog(state, spaces) {
  return {
    bots: state.bots.map(bot => ({ id: bot.id, name: cleanText(bot.name, 40).trim() || 'Bot' })),
    workspaces: spaces.map(space => ({ id: space.id, name: cleanText(space.name, 120).trim() || '工作空间',
      memberBotIds: space.memberBotIds.slice() }))
  };
}

function portablePatch(value) {
  const patch = normalizeBotSettings(value, { partial: true });
  const labels = { name: 40, persona: 8000, style: 8000, title: 80, section: 80, role: 80, model: 160 };
  for (const [key, limit] of Object.entries(labels)) {
    if (key in patch) patch[key] = cleanText(patch[key], limit);
  }
  if ('name' in patch && !patch.name.trim()) patch.name = 'Bot';
  if (patch.skills) patch.skills = cleanSkills(patch.skills, INSTANCE_LIMITS.skills, { name: 120, description: 8000 });
  if (patch.tags) patch.tags = cleanTags(patch.tags);
  if (patch.roleLabelOverrides) patch.roleLabelOverrides = cleanRoleLabels(patch.roleLabelOverrides);
  if (patch.harness && !HARNESS.has(patch.harness)) patch.harness = 'dsh';
  return normalizeBotSettings(patch, { partial: true });
}

function pickFields(source, keys) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
}

function normalizeProfilePackage(input) {
  checkObject(input, ['schema', 'scope', 'profile', 'workspaces', 'requirements']);
  if (input.schema !== SCHEMA || !['vault', 'custom'].includes(input.scope)) invalid('这个 Profile 包版本暂不支持。');
  const checked = meta.validateProfile(input.profile);
  if (!checked.ok) invalid(checked.message, checked.code);
  const profile = structuredClone(input.profile);
  if (!profile.bots.length || profile.source.device || (input.scope === 'custom' && profile.primaryBotId !== null)) {
    invalid('便携 Profile 的 Bot 范围或来源无效。');
  }
  const botIds = new Set(profile.bots.map(bot => bot.id));
  const modelIds = new Set(profile.profiles.map(model => model.id));
  if (profile.bots.some(bot => bot.agent || bot.toolsEnabled || bot.containerEnabled || bot.channels.length ||
    !HARNESS.has(bot.harness) || ['bindingHint', 'originHost', 'agentWorkspaceProfile'].some(key => key in bot)) ||
    profile.profiles.some(model => model.baseUrl)) invalid('便携 Profile 含本机连接或权限。');
  if (!Array.isArray(input.workspaces) || input.workspaces.length > MAX_SPACES) invalid('工作空间数量超出上限。');
  const workspaces = input.workspaces.map(space => {
    checkObject(space, ['id', 'name', 'leaderBotId', 'members', 'profile', 'bindings']);
    if (!isId(space.id) || typeof space.name !== 'string' || !space.name.trim() || space.name.length > 120 ||
      !Array.isArray(space.members) || !space.members.length || space.members.length > meta.MAX_BOTS) invalid('空间配置或成员无效。');
    const workspaceProfile = cleanWorkspaceProfile(space.profile);
    const members = space.members.map(member => {
      checkObject(member, ['botId', 'patch']);
      if (!botIds.has(member.botId)) invalid('工作空间引用了包外的 Bot。');
      if (member.patch === undefined) return { botId: member.botId };
      checkObject(member.patch, PATCH_FIELDS);
      const patch = portablePatch(member.patch);
      if (Object.hasOwn(patch, 'providerId') && !modelIds.has(patch.providerId)) invalid('空间成员引用了包外的模型连接。');
      return { botId: member.botId, patch };
    });
    const membersById = new Set(ids(members.map(member => member.botId), meta.MAX_BOTS));
    if (space.leaderBotId !== null && !membersById.has(space.leaderBotId)) invalid('工作空间负责人必须属于所选成员。');
    checkObject(space.bindings, workspaceProfile.roles.map(role => role.id));
    if (Object.values(space.bindings).some(id => !membersById.has(id))) invalid('角色绑定指向包外的成员。');
    return { id: space.id, name: cleanText(space.name, 120).trim() || '工作空间', leaderBotId: space.leaderBotId,
      members, profile: workspaceProfile, bindings: { ...space.bindings } };
  });
  ids(workspaces.map(space => space.id), MAX_SPACES);
  if (!Array.isArray(input.requirements) || input.requirements.length > MAX_REQUIREMENTS) invalid('依赖数量无效。');
  const requirements = input.requirements.map(requirement => {
    checkObject(requirement, ['kind', 'id', 'version']);
    if (!['executor', 'plugin', 'host'].includes(requirement.kind) || !dependencyId(requirement.id) ||
      ('version' in requirement && !dependencyId(requirement.version))) invalid('依赖声明格式无效。');
    return { kind: requirement.kind, id: requirement.id, ...(requirement.version ? { version: requirement.version } : {}) };
  });
  if (new Set(requirements.map(value => JSON.stringify(value))).size !== requirements.length) invalid('依赖重复。');
  return { schema: SCHEMA, scope: input.scope, profile, workspaces, requirements };
}

function project({ selection: input, state, config, spaces, readWorkspace, readInstance, readRequirements,
  appVersion = '', defaultProvider = {}, now = Date.now() }) {
  const selection = normalizeSelection(input);
  const whole = selection.scope === 'vault';
  const requestedSpaces = new Set(selection.spaceIds);
  const selectedSpaces = whole ? spaces : spaces.filter(space => requestedSpaces.has(space.id));
  const wantedBots = new Set(whole ? state.bots.map(bot => bot.id) : selection.botIds);
  const excluded = new Set(selection.excludedBotIds);
  if (!whole && selectedSpaces.length !== requestedSpaces.size) invalid('工作空间已变更，请更新范围。', 'PROFILE_SCOPE_CHANGED');
  const spaceValues = selectedSpaces.map(space => {
    const members = space.memberBotIds.filter(id => !excluded.has(id));
    if (!members.length) invalid('「' + cleanText(space.name, 120) + '」至少需要保留一个成员。');
    members.forEach(id => wantedBots.add(id));
    return { space, members };
  });
  const selectedBots = state.bots.filter(bot => wantedBots.has(bot.id));
  if (!selectedBots.length) invalid('请至少选择一个 Bot 或工作空间。');
  if (selectedBots.length !== wantedBots.size) invalid('成员名单已变更，请更新范围。', 'PROFILE_SCOPE_CHANGED');
  const requirements = new Map();
  const addRequirement = (kind, id, version) => {
    if (!dependencyId(id)) return;
    const requirement = { kind, id, ...(dependencyId(version) ? { version } : {}) };
    requirements.set(JSON.stringify(requirement), requirement);
  };
  const wantedProfiles = new Set();
  const recordProvider = providerId => {
    if (providerId) wantedProfiles.add(providerId);
  };
  const bots = selectedBots.map(raw => {
    if (raw.agent?.id) addRequirement('executor', raw.agent.id);
    if (raw.harness && !HARNESS.has(raw.harness)) addRequirement('executor', raw.harness);
    if (raw.executionLocation && raw.executionLocation !== 'local') addRequirement('host', 'external-host');
    for (const requirement of readRequirements?.(raw.id) || []) addRequirement(requirement.kind, requirement.id, requirement.version);
    recordProvider(raw.providerId);
    const safe = pickFields(raw, ['id', 'temperature']);
    return { ...safe, name: cleanText(raw.name || raw.id, 40).trim() || 'Bot',
      persona: cleanText(raw.persona, 8000), model: cleanText(raw.model, 160),
      providerId: raw.providerId || '',
      ...(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(raw.avatar || '') ? { avatar: raw.avatar } : {}),
      color: /^#(?:[a-f0-9]{3}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(raw.color || '') ? raw.color : '#7aa2f7',
      tags: cleanTags(raw.tags), roleLabelOverrides: cleanRoleLabels(raw.roleLabelOverrides),
      ...('title' in raw ? { title: cleanText(raw.title, 80) } : {}), ...('section' in raw ? { section: cleanText(raw.section, 80) } : {}),
      skills: cleanSkills(raw.skills || []), harness: HARNESS.has(raw.harness) ? raw.harness : 'dsh',
      toolsEnabled: false, containerEnabled: false, channels: {}, agent: null };
  });
  const workspaces = spaceValues.map(({ space, members }) => {
    const record = readWorkspace(space.id);
    const bindings = Object.fromEntries(Object.entries(record.bindings).filter(([, botId]) => members.includes(botId)));
    const included = members.map(botId => {
      const stored = readInstance(space.id, botId);
      // A fresh organization instance has no private skills and inherits the
      // class role labels. Compare with those same creation defaults.
      const defaults = snapshotBotSettings(bots.find(bot => bot.id === botId));
      delete defaults.roleLabelOverrides;
      const base = portablePatch(pickFields(defaults, PATCH_FIELDS));
      if (stored.execution?.kind === 'native') addRequirement('executor', stored.execution.agentId);
      if (stored.execution?.kind === 'node') addRequirement('host', 'external-host');
      if (stored.profile.harness && !HARNESS.has(stored.profile.harness)) addRequirement('executor', stored.profile.harness);
      if (stored.sharedAssets?.version > 0) addRequirement('host', 'workspace-assets');
      const fields = portablePatch(pickFields(stored.profile, PATCH_FIELDS));
      if (fields.roleLabelOverrides && !Object.keys(fields.roleLabelOverrides).length) delete fields.roleLabelOverrides;
      const delta = Object.fromEntries(Object.entries(fields).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(base[key])));
      if (!Object.keys(delta).length) return { botId };
      recordProvider(delta.providerId);
      return { botId, patch: delta };
    });
    return { id: space.id, name: cleanText(space.name, 120).trim() || '工作空间',
      leaderBotId: members.includes(space.leaderBotId) ? space.leaderBotId : null,
      members: included, profile: cleanWorkspaceProfile(record.profile), bindings };
  });
  const hasDefault = bots.some(bot => !bot.providerId) || workspaces.some(space => space.members.some(member => member.patch?.providerId === ''));
  let activeProfileId = whole || hasDefault ? config.activeProfileId || '' : '';
  recordProvider(activeProfileId);
  const profiles = (config.profiles || []).filter(model => whole || wantedProfiles.has(model.id)).map(model => ({
    id: model.id, name: cleanText(model.name || model.id, 80).trim() || model.id, model: cleanText(model.model, 160), baseUrl: ''
  }));
  const profileIds = new Set(profiles.map(model => model.id));
  for (const id of wantedProfiles) if (!profileIds.has(id)) profiles.push({ id, name: id, model: '', baseUrl: '' });
  if (hasDefault && !activeProfileId) {
    const ids = new Set(profiles.map(model => model.id));
    activeProfileId = 'legacy-default';
    for (let index = 2; ids.has(activeProfileId); index++) activeProfileId = 'legacy-default-' + index;
    profiles.push({ id: activeProfileId, name: '默认模型连接', model: cleanText(defaultProvider.model, 160), baseUrl: '' });
  }
  if (hasDefault) for (const space of workspaces) for (const member of space.members) {
    if (member.patch?.providerId === '') member.patch.providerId = activeProfileId;
  }
  const preferences = whole ? {
    ...state, botRoleLabels: cleanRoleLabels(state.botRoleLabels),
    hiddenBotIds: (state.hiddenBotIds || []).filter(id => wantedBots.has(id))
  } : {};
  const profile = meta.exportProfile({
    ...preferences, bots, primaryBotId: whole && wantedBots.has(state.primaryBotId) ? state.primaryBotId : null,
    shared: { skills: whole ? cleanSkills(state.shared?.skills || [], meta.MAX_SHARED_SKILLS) : [] }
  }, { profiles, activeProfileId }, { appVersion, defaultProvider: { model: cleanText(defaultProvider.model, 160) } });
  const hidden = [...new Set([...(profile.preferences.hiddenBotIds || []), ...meta.codexExecutorBotIds(selectedBots, profile.primaryBotId)])];
  if (hidden.length) profile.preferences.hiddenBotIds = hidden;
  profile.exportedAt = now;
  return normalizeProfilePackage({ schema: SCHEMA, scope: selection.scope, profile, workspaces,
    requirements: [...requirements.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
}

function previewPackage(packageValue) {
  const unboundRoles = packageValue.workspaces.reduce((count, space) =>
    count + space.profile.roles.filter(role => !Object.hasOwn(space.bindings, role.id)).length, 0);
  const warnings = [];
  if (unboundRoles) warnings.push([`${unboundRoles} 个空间角色需要在接收端选择成员。`, `${unboundRoles} workspace roles still need a local member.`]);
  if (packageValue.workspaces.some(space => space.leaderBotId === null)) warnings.push([
    '未选择原负责人时，导入会使用该空间的首位成员。', 'The workspace uses its first member when the original lead is unselected.']);
  if (packageValue.requirements.length) warnings.push([
    '模型、执行器和插件需在接收端连接或安装。', 'Connect or install the models, executors and plugins locally.']);
  else if (packageValue.profile.profiles.length) warnings.push(['模型需要在接收端重新连接。', 'Reconnect the models locally.']);
  if (packageValue.profile.preferences.hiddenBotIds?.length) warnings.push([
    '配置中的隐藏 Bot 会一并导入，可从「隐藏空间」查看和恢复显示。',
    'Hidden Bots are included in the import. See Hidden Bots to view or show them.']);
  const inline = (value, limit) => {
    const text = cleanText(value, limit + 1).replace(/\s+/g, ' ').trim();
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  };
  const botRoles = packageValue.profile.bots.slice(0, 5).map(bot => ({
    name: inline(bot.name, 40),
    roles: [...new Set([bot.title, ...cleanTags(bot.tags).filter(tag => tag.type === 'role').map(tag => tag.label)]
      .map(label => inline(label, 48)).filter(Boolean))].slice(0, 4),
    instructions: inline(bot.persona, 240),
    skills: (bot.skills || []).slice(0, 5).map(skill => inline(skill.name, 40)).filter(Boolean),
    moreSkills: Math.max(0, (bot.skills || []).length - 5),
    harness: HARNESS.has(bot.harness) ? bot.harness : 'dsh',
  }));
  const executorRequirements = [...new Set(packageValue.requirements.filter(item => item.kind === 'executor').map(item => item.id))];
  return {
    digest: hash({ ...packageValue, profile: { ...packageValue.profile, exportedAt: 0 } }),
    summary: { bots: packageValue.profile.bots.length, workspaces: packageValue.workspaces.length,
      models: packageValue.profile.profiles.length, requirements: packageValue.requirements.length, unboundRoles },
    warnings: warnings.map(([zh]) => zh), warningsEn: warnings.map(([, en]) => en),
    botRoles, executorRequirements: executorRequirements.slice(0, 8)
  };
}

function isPackageDocument(value) {
  return value?.schema === SCHEMA || value?.schema === MARKET_DRAFT_SCHEMA;
}

function readPackageDocument(value) {
  return normalizeProfilePackage(value?.schema === MARKET_DRAFT_SCHEMA ? value.profilePackage : value);
}

module.exports = { SCHEMA, MARKET_DRAFT_SCHEMA, catalog, project, previewPackage, readPackageDocument, isPackageDocument, normalizeSelection };
