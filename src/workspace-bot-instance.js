'use strict';

// This sidecar shares the organization owner's lock. It never issues model
// authority and must not be opened independently by an Agent or network peer.
const { normalizeRoleLabels } = require('./bot-role-labels');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');
const { normalizeOrganization } = require('./organization-scopes');
const { validTags } = require('./bot-scope');

const SCHEMA = 'openbot.workspace-bot-instances/1';
const FILE_NAME = 'workspace-bot-instances.json';
const LIMITS = Object.freeze({ bots: 500, spaces: 500, instances: 5000, bytes: MAX_PROFILE_BYTES,
  skills: 32, skillBytes: 64 * 1024 });
const PROFILE_FIELDS = Object.freeze(['name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section',
  'tags', 'skills', 'model', 'providerId', 'temperature', 'harness', 'toolsEnabled', 'containerEnabled', 'roleLabelOverrides']);
const DEFAULTS = Object.freeze({ name: 'Bot', persona: '', avatar: 'pal-peek', color: '#7aa2f7', role: '', style: '',
  title: '', section: '', tags: Object.freeze([]), skills: Object.freeze([]), model: '', providerId: '', temperature: 0.7,
  harness: '', toolsEnabled: false, containerEnabled: false });
const clone = value => JSON.parse(JSON.stringify(value));
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function invalid(message) { fail('WORKSPACE_INSTANCE_INVALID', message); }
function dataObject(value, allowed, required = allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('Bot 实例配置必须是普通数据对象。');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) invalid('Bot 实例配置含有不支持或缺失的字段。');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}
function denseArray(value, max, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid(label + ' 必须是有界普通列表。');
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid(label + ' 必须只含普通数据。');
    return descriptor.value;
  });
}
function id(value) {
  if (!validBotId(value)) invalid('工作空间或 Bot 标识无效。');
  return value;
}
function revision(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid('Bot 实例版本无效。');
  return value;
}
function text(value, maximum, label, required = false) {
  if (typeof value !== 'string' || value.length > maximum || value.includes('\0') || (required && !value.trim())) {
    invalid(label + ' 为空、格式错误或超过长度上限。');
  }
  return value;
}
function tags(value) {
  const list = denseArray(value, 24, 'Bot 标签').map(item => dataObject(item, ['type', 'label']));
  if (!validTags(list)) invalid('Bot 标签无效。');
  return list;
}
function skills(value) {
  const seen = new Set();
  const result = denseArray(value, LIMITS.skills, 'Bot 技能').map(item => {
    const input = dataObject(item, ['id', 'name', 'desc']), skillId = id(input.id);
    if (seen.has(skillId)) invalid('Bot 技能标识重复。');
    seen.add(skillId);
    return { id: skillId, name: text(input.name, 120, 'Bot 技能名称', true).trim(), desc: text(input.desc, 8000, 'Bot 技能说明') };
  });
  if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.skillBytes) invalid('Bot 技能说明总量超过 64 KiB 上限。');
  return result;
}
function normalizeSharedAssets(value) {
  const raw = dataObject(value, ['version', 'disabledSkillIds']);
  const version = revision(raw.version), seen = new Set();
  const disabledSkillIds = denseArray(raw.disabledSkillIds, LIMITS.skills, '停用共享技能').map(value => {
    const skillId = id(value);
    if (seen.has(skillId)) invalid('停用共享技能不能重复。');
    seen.add(skillId); return skillId;
  });
  if (!version && disabledSkillIds.length) invalid('未引用共享版本时不能停用共享技能。');
  return { version, disabledSkillIds };
}
function projectSkills(value) {
  const projected = denseArray(value, LIMITS.skills, 'Bot 技能').map(item => {
    if (!item || Object.getPrototypeOf(item) !== Object.prototype) invalid('Bot 技能必须是普通数据。');
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value')) ||
        ['id', 'name'].some(key => !Object.hasOwn(descriptors, key))) invalid('Bot 技能不能含可执行或缺失的配置属性。');
    return Object.fromEntries(['id', 'name', 'desc'].map(key => [key, descriptors[key] ? descriptors[key].value : '']));
  });
  return skills(projected);
}

/** Shared strict configuration validator; private Bot data is never a field. */
function normalizeBotSettings(value, { partial = false } = {}) {
  if (typeof partial !== 'boolean') invalid('Bot 配置校验方式无效。');
  const input = dataObject(value, PROFILE_FIELDS, partial ? [] : PROFILE_FIELDS.filter(key => key !== 'roleLabelOverrides')), result = {};
  if (partial && !Object.keys(input).length) invalid('没有要修改的 Bot 设置。');
  for (const key of PROFILE_FIELDS) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (key === 'roleLabelOverrides') result[key] = normalizeRoleLabels(value);
    else if (key === 'name') result[key] = text(value, 40, 'Bot 名称', true).trim();
    else if (['persona', 'style'].includes(key)) result[key] = text(value, 8000, 'Bot 工作说明');
    else if (['title', 'section', 'role'].includes(key)) result[key] = text(value, 80, 'Bot 身份说明').trim();
    else if (key === 'model') result[key] = text(value, 160, 'Bot 模型').trim();
    else if (key === 'avatar') {
      if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)) invalid('Bot 头像必须是内置形象标识。');
      result[key] = value;
    } else if (key === 'color') {
      if (typeof value !== 'string' || !/^#(?:[a-f0-9]{3}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(value)) invalid('Bot 颜色必须是 HEX 颜色。');
      result[key] = value;
    } else if (['providerId', 'harness'].includes(key)) {
      if (value !== '' && !validBotId(value) || key === 'providerId' && typeof value === 'string' && value.length > 64) {
        invalid('模型连接或 Harness 标识无效。');
      }
      result[key] = value;
    } else if (key === 'temperature') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) invalid('模型温度必须在 0 到 2 之间。');
      result[key] = value;
    } else if (key === 'tags') result[key] = tags(value);
    else if (key === 'skills') result[key] = skills(value);
    else {
      if (typeof value !== 'boolean') invalid('Bot 能力开关必须是布尔值。');
      result[key] = value;
    }
  }
  return result;
}

/** A class provides initial defaults only, not a live prototype or private data. */
function snapshotBotSettings(bot, { includeSkills = false } = {}) {
  if (typeof includeSkills !== 'boolean') invalid('Bot 技能快照方式无效。');
  if (!bot || Object.getPrototypeOf(bot) !== Object.prototype) invalid('Bot 类配置必须是普通对象。');
  const values = { ...DEFAULTS, tags: [], skills: [] };
  for (const key of PROFILE_FIELDS) {
    if (key === 'skills' && !includeSkills) continue;
    const descriptor = Object.getOwnPropertyDescriptor(bot, key);
    if (!descriptor) continue;
    if (!Object.hasOwn(descriptor, 'value')) invalid('Bot 类配置不能含可执行属性。');
    values[key] = key === 'skills' ? projectSkills(descriptor.value) : descriptor.value;
  }
  return normalizeBotSettings(values);
}

function normalizeExecution(value) {
  const input = dataObject(value, ['kind', 'agentId', 'transport', 'nodeHostId']);
  if (!['api', 'native', 'node'].includes(input.kind) ||
      (input.agentId !== '' && !validBotId(input.agentId)) || !['', 'cli', 'acp', 'appserver', 'agui'].includes(input.transport) ||
      typeof input.nodeHostId !== 'string' || (input.nodeHostId !== '' &&
        (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(input.nodeHostId) || ['__proto__', 'constructor', 'prototype'].includes(input.nodeHostId)))) {
    invalid('Bot 实例执行来源声明无效。');
  }
  if ((input.kind === 'api' && (input.agentId || input.transport || input.nodeHostId)) ||
      (input.kind === 'native' && input.nodeHostId) || (input.kind === 'node' && (input.agentId || input.transport))) {
    invalid('Bot 实例执行来源声明不一致。');
  }
  return input;
}

/** Freeze the execution kind, without copying credentials or a live binding. */
function snapshotExecution(bot) {
  if (!bot || Object.getPrototypeOf(bot) !== Object.prototype) invalid('Bot 类配置必须是普通对象。');
  const ownData = (value, key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    if (!Object.hasOwn(descriptor, 'value')) invalid('Bot 执行来源不能含可执行属性。');
    return descriptor.value;
  };
  const location = ownData(bot, 'executionLocation'), hostId = ownData(bot, 'nodeHostId');
  if (location != null && !['', 'local', 'node', 'remote'].includes(location) || hostId != null && typeof hostId !== 'string') {
    invalid('Bot 原始执行来源无效，不能自动回退 API。');
  }
  if (['node', 'remote'].includes(location) || hostId) {
    return normalizeExecution({ kind: 'node', agentId: '', transport: '', nodeHostId: hostId == null ? '' : hostId });
  }
  const agent = ownData(bot, 'agent'), binding = ownData(bot, 'workspaceBinding'), needsSetup = ownData(bot, 'agentWorkspaceNeedsSetup');
  let agentId = '', transport = '';
  if (agent != null) {
    if (Object.getPrototypeOf(agent) !== Object.prototype) invalid('Bot 原生执行声明必须是普通对象。');
    agentId = ownData(agent, 'id') ?? '';
    transport = ownData(agent, 'transport') ?? (agentId ? 'cli' : '');
  }
  return normalizeExecution({ kind: agentId || binding != null || needsSetup === true ? 'native' : 'api',
    agentId, transport, nodeHostId: '' });
}

function normalizeDocument(input) {
  const data = dataObject(input, ['schema', 'revision', 'records']);
  if (data.schema !== SCHEMA) invalid('不支持这个 Bot 实例存储版本。');
  const documentRevision = revision(data.revision), pairs = new Set(), instances = new Set();
  const records = denseArray(data.records, LIMITS.instances, 'Bot 实例记录').map(value => {
    const raw = dataObject(value, ['instanceId', 'spaceId', 'botId', 'revision', 'profile', 'execution', 'sharedAssets'],
      ['instanceId', 'spaceId', 'botId', 'revision', 'profile', 'execution']);
    if (typeof raw.instanceId !== 'string' || !/^instance_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(raw.instanceId)) {
      invalid('Bot 实例身份无效。');
    }
    const spaceId = id(raw.spaceId), botId = id(raw.botId), pair = spaceId + '\0' + botId;
    if (pairs.has(pair) || instances.has(raw.instanceId)) invalid('Bot 实例身份或空间成员重复。');
    pairs.add(pair); instances.add(raw.instanceId);
    const recordRevision = revision(raw.revision, 1);
    if (recordRevision > documentRevision) invalid('Bot 实例版本关系无效。');
    return { instanceId: raw.instanceId, spaceId, botId, revision: recordRevision,
      profile: normalizeBotSettings(raw.profile), execution: normalizeExecution(raw.execution),
      sharedAssets: normalizeSharedAssets(Object.hasOwn(raw, 'sharedAssets') ? raw.sharedAssets : { version: 0, disabledSkillIds: [] }) };
  });
  if ((records.length === 0) !== (documentRevision === 0)) invalid('Bot 实例存储版本关系无效。');
  return { schema: SCHEMA, revision: documentRevision, records };
}
function exists(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function stamp(stat) {
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function regularOrMissing(file) {
  const stat = exists(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    fail('WORKSPACE_INSTANCE_UNSAFE_FILE', 'Bot 实例必须存放于本人拥有的私有普通文件。');
  }
  return stat;
}
function privateDirectory(home) {
  const stat = exists(home);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    fail('WORKSPACE_INSTANCE_UNSAFE_FILE', 'Bot 实例资料目录必须为本人拥有的私有目录。');
  }
  return stat;
}

function openWorkspaceBotInstances({ home, assertOpen = () => {}, persist = writeJson, getClassAssetsVersion = () => 0 } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') || typeof persist !== 'function' || typeof assertOpen !== 'function' || typeof getClassAssetsVersion !== 'function') {
    invalid('需要明确的 Bot 实例资料目录和宿主存储接口。');
  }
  const directory = privateDirectory(home), file = path.join(home, FILE_NAME);
  let state = { schema: SCHEMA, revision: 0, records: [] }, sealed = false;
  let mainStamp = stamp(regularOrMissing(file)), backupStamp = stamp(regularOrMissing(file + '.bak'));
  if (mainStamp) {
    try {
      state = normalizeDocument(readProfileFile(file));
      if (mainStamp !== stamp(regularOrMissing(file)) || backupStamp !== stamp(regularOrMissing(file + '.bak'))) throw new Error('changed during read');
    } catch (_) { fail('WORKSPACE_INSTANCE_RECOVERY_REQUIRED', '无法确认 Bot 实例记录；没有自动恢复旧备份。'); }
  } else if (backupStamp) fail('WORKSPACE_INSTANCE_RECOVERY_REQUIRED', 'Bot 实例主文件缺失但备份存在；没有自动恢复旧配置。');

  function ready() {
    if (sealed) fail('WORKSPACE_INSTANCE_RECOVERY_REQUIRED', 'Bot 实例存储已封闭，请关闭后核查资料。');
    const allowed = assertOpen();
    if (allowed && typeof allowed.then === 'function') {
      Promise.resolve(allowed).catch(() => {});
      invalid('Bot 实例宿主检查必须同步完成。');
    }
    const current = privateDirectory(home);
    if (current.ino !== directory.ino || current.dev !== directory.dev ||
        mainStamp !== stamp(regularOrMissing(file)) || backupStamp !== stamp(regularOrMissing(file + '.bak'))) {
      sealed = true;
      fail('WORKSPACE_INSTANCE_RECOVERY_REQUIRED', 'Bot 实例资料已在宿主之外变化，已停止访问；没有覆盖外部改动。');
    }
  }
  function commit(records) {
    ready();
    if (state.revision === Number.MAX_SAFE_INTEGER) invalid('Bot 实例存储版本已达上限。');
    const next = normalizeDocument({ schema: SCHEMA, revision: state.revision + 1, records });
    if (Buffer.byteLength(JSON.stringify(next)) > LIMITS.bytes) invalid('Bot 实例资料超过大小上限。');
    try {
      // Re-read before replacing even if an external writer preserved metadata.
      if (mainStamp && JSON.stringify(normalizeDocument(readProfileFile(file))) !== JSON.stringify(state)) throw new Error('external edit');
      persist(file, next);
      const fd = fs.openSync(home, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const currentDirectory = privateDirectory(home);
      if (currentDirectory.ino !== directory.ino || currentDirectory.dev !== directory.dev) throw new Error('directory changed');
      const before = regularOrMissing(file), backup = regularOrMissing(file + '.bak');
      if (!before) throw new Error('missing committed record');
      const saved = normalizeDocument(readProfileFile(file));
      if (stamp(before) !== stamp(regularOrMissing(file)) || stamp(backup) !== stamp(regularOrMissing(file + '.bak')) ||
          JSON.stringify(saved) !== JSON.stringify(next)) throw new Error('unconfirmed write');
      state = saved; mainStamp = stamp(before); backupStamp = stamp(backup);
    } catch (_) {
      sealed = true;
      fail('WORKSPACE_INSTANCE_RECOVERY_REQUIRED', 'Bot 实例写入未确认，已停止访问；没有自动恢复旧备份。');
    }
  }
  function get(spaceId, botId) {
    ready(); id(spaceId); id(botId);
    const found = state.records.find(item => item.spaceId === spaceId && item.botId === botId);
    return found ? clone(found) : null;
  }
  function newRecord(spaceId, botId, bot) {
    const descriptor = bot && Object.getOwnPropertyDescriptor(bot, 'id');
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || descriptor.value !== botId) invalid('Bot 类身份与空间成员不一致。');
    const profile = snapshotBotSettings(bot);
    delete profile.roleLabelOverrides; // Cosmetic labels inherit the live class unless explicitly overridden.
    return { instanceId: 'instance_' + crypto.randomUUID(), spaceId, botId, revision: 1,
      profile, execution: snapshotExecution(bot),
      sharedAssets: normalizeSharedAssets({ version: getClassAssetsVersion(botId), disabledSkillIds: [] }) };
  }
  function ensure(input) {
    ready(); const data = dataObject(input, ['spaceId', 'botId', 'bot']), spaceId = id(data.spaceId), botId = id(data.botId);
    const descriptor = data.bot && Object.getOwnPropertyDescriptor(data.bot, 'id');
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || descriptor.value !== botId) invalid('Bot 类身份与空间成员不一致。');
    const found = state.records.find(item => item.spaceId === spaceId && item.botId === botId);
    if (found) return clone(found);
    if (state.records.length >= LIMITS.instances) invalid('Bot 实例数量已达上限。');
    const record = newRecord(spaceId, botId, data.bot);
    commit([...state.records, record]);
    return clone(record);
  }
  function reconcile(input) {
    ready(); const data = dataObject(input, ['organization', 'bots']);
    const organization = normalizeOrganization(data.organization), bots = denseArray(data.bots, LIMITS.bots, 'Bot 类目录'), byId = new Map();
    if (organization.spaces.length > LIMITS.spaces) invalid('工作空间数量超过上限。');
    for (const bot of bots) {
      if (!bot || Object.getPrototypeOf(bot) !== Object.prototype) invalid('Bot 类目录必须是普通数据。');
      const descriptor = Object.getOwnPropertyDescriptor(bot, 'id');
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid('Bot 类目录缺少有效身份。');
      const botId = id(descriptor.value);
      if (byId.has(botId)) invalid('Bot 类目录有重复身份。');
      byId.set(botId, bot);
    }
    const records = [...state.records], known = new Set(records.map(item => item.spaceId + '\0' + item.botId));
    // Validate every active member before the single durable write. Existing
    // retired records are retained; membership authority remains in org core.
    for (const space of organization.spaces) for (const botId of space.memberBotIds) {
      if (!byId.has(botId)) invalid('工作空间成员缺少对应 Bot 类。');
      const pair = space.id + '\0' + botId;
      if (known.has(pair)) continue;
      if (records.length >= LIMITS.instances) invalid('Bot 实例数量已达上限。');
      records.push(newRecord(space.id, botId, byId.get(botId))); known.add(pair);
    }
    if (records.length !== state.records.length) commit(records);
    return clone(state.records);
  }
  function save(input) {
    ready(); const data = dataObject(input, ['spaceId', 'botId', 'expectedRevision', 'patch']);
    const spaceId = id(data.spaceId), botId = id(data.botId), expectedRevision = revision(data.expectedRevision);
    const current = state.records.find(item => item.spaceId === spaceId && item.botId === botId);
    if (!current) fail('WORKSPACE_INSTANCE_NOT_FOUND', '这个空间的 Bot 实例尚未创建。');
    if (expectedRevision !== current.revision) fail('STALE_REVISION', 'Bot 实例已更新，请重新读取后编辑。');
    if (current.revision === Number.MAX_SAFE_INTEGER) invalid('Bot 实例版本已达上限。');
    const patch = normalizeBotSettings(data.patch, { partial: true });
    const profile = normalizeBotSettings({ ...current.profile, ...patch });
    if (Object.hasOwn(patch,'roleLabelOverrides') && !Object.keys(patch.roleLabelOverrides).length) delete profile.roleLabelOverrides;
    const record = { ...current, revision: current.revision + 1, profile };
    commit(state.records.map(item => item === current ? record : item));
    return clone(record);
  }
  function bindSharedAssets(input) {
    ready(); const data = dataObject(input, ['spaceId', 'botId', 'expectedRevision', 'version', 'disabledSkillIds']);
    const spaceId = id(data.spaceId), botId = id(data.botId), expectedRevision = revision(data.expectedRevision);
    const current = state.records.find(item => item.spaceId === spaceId && item.botId === botId);
    if (!current) fail('WORKSPACE_INSTANCE_NOT_FOUND', '这个空间的 Bot 实例尚未创建。');
    if (current.revision !== expectedRevision) fail('STALE_REVISION', 'Bot 实例已更新，请重新读取后绑定。');
    if (current.revision === Number.MAX_SAFE_INTEGER) invalid('Bot 实例版本已达上限。');
    const sharedAssets = normalizeSharedAssets({ version: data.version, disabledSkillIds: data.disabledSkillIds });
    const record = { ...current, revision: current.revision + 1, sharedAssets };
    commit(state.records.map(item => item === current ? record : item));
    return clone(record);
  }
  return Object.freeze({ get, ensure, reconcile, save, bindSharedAssets,
    list() { ready(); return clone(state.records); }, snapshot() { ready(); return clone(state); },
    get revision() { ready(); return state.revision; } });
}

module.exports = { SCHEMA, FILE_NAME, LIMITS, PROFILE_FIELDS, normalizeBotSettings, snapshotBotSettings,
  normalizeExecution, snapshotExecution, normalizeSharedAssets, normalizeDocument, openWorkspaceBotInstances };
