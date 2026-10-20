'use strict';

// Private sidecar of the already-locked organization store. Only the desktop
// owner service may call this API; portable files never contain these bindings.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');
const { writeJson, validBotId } = require('./persistence');
const { normalizeProfile, defaultProfile } = require('./workspace-meta-profile');
const SCHEMA = 'openbot.workspace-profiles/1';
const FILE_NAME = 'workspace-profiles.json';
const clone = value => JSON.parse(JSON.stringify(value));
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function invalid(message) { fail('WORKSPACE_PROFILE_INVALID', message); }
function object(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !keys.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) invalid('工作空间 Profile 记录格式不正确。');
  return value;
}
function id(value) { if (!validBotId(value)) invalid('工作空间或 Bot 标识不正确。'); return value; }
function revision(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid('工作空间 Profile 版本不正确。');
  return value;
}
function bindings(value, profile, members) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length > profile.roles.length) invalid('角色绑定格式不正确。');
  const roles = new Set(profile.roles.map(role => role.id)), result = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !roles.has(key) || !Object.hasOwn(descriptor, 'value')) invalid('角色绑定引用了不存在的角色。');
    const botId = id(descriptor.value);
    if (members && !members.has(botId)) invalid('角色只能分配给当前工作空间成员。');
    result[key] = botId;
  }
  return result;
}
function normalizeDocument(input) {
  object(input, ['schema', 'revision', 'records']);
  if (input.schema !== SCHEMA) invalid('不支持这个工作空间 Profile 存储版本。');
  if (!Array.isArray(input.records) || Object.getPrototypeOf(input.records) !== Array.prototype || input.records.length > 100 ||
      Reflect.ownKeys(input.records).length !== input.records.length + 1) invalid('工作空间 Profile 记录过多或格式不正确。');
  const spaces = new Set(), profiles = new Set(), records = [];
  for (let index = 0; index < input.records.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input.records, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid('工作空间 Profile 记录必须是普通数据。');
    const raw = object(descriptor.value, ['spaceId', 'profileId', 'revision', 'profile', 'bindings']);
    const spaceId = id(raw.spaceId), profileId = id(raw.profileId), profile = normalizeProfile(raw.profile);
    if (spaces.has(spaceId) || profiles.has(profileId)) invalid('工作空间 Profile 身份重复。');
    spaces.add(spaceId); profiles.add(profileId);
    const recordRevision = revision(raw.revision, 1);
    if (recordRevision > input.revision) invalid('工作空间 Profile 版本关系不正确。');
    records.push({ spaceId, profileId, revision: recordRevision, profile, bindings: bindings(raw.bindings, profile) });
  }
  return { schema: SCHEMA, revision: revision(input.revision), records };
}
function exists(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function regularOrMissing(file) {
  const stat = exists(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    fail('WORKSPACE_PROFILE_UNSAFE_FILE', '工作空间 Profile 必须存放于本人拥有的私有普通文件。');
  }
  return stat;
}
function privateDirectory(home) {
  const stat = exists(home);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    fail('WORKSPACE_PROFILE_UNSAFE_FILE', '工作空间 Profile 资料目录必须为本人拥有的私有目录。');
  }
  return stat;
}

function openWorkspaceProfileStore({ home, persist = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || typeof persist !== 'function') invalid('需要明确的工作空间资料目录。');
  const directory = privateDirectory(home), file = path.join(home, FILE_NAME);
  let state = { schema: SCHEMA, revision: 0, records: [] }, sealed = false;
  const stat = regularOrMissing(file), backup = regularOrMissing(file + '.bak');
  if (stat) {
    try { state = normalizeDocument(readProfileFile(file)); }
    catch (_) { fail('WORKSPACE_PROFILE_RECOVERY_REQUIRED', '无法确认工作空间 Profile 记录；没有自动恢复旧备份，请核查资料。'); }
  } else if (backup) {
    fail('WORKSPACE_PROFILE_RECOVERY_REQUIRED', '工作空间 Profile 主文件缺失但备份存在；没有自动恢复旧配置，请核查资料。');
  }
  function ready() {
    if (sealed) fail('WORKSPACE_PROFILE_RECOVERY_REQUIRED', '工作空间 Profile 写入未确认，已停止访问，请关闭后核查资料。');
    const current = privateDirectory(home);
    if (current.ino !== directory.ino || current.dev !== directory.dev) {
      sealed = true;
      fail('WORKSPACE_PROFILE_RECOVERY_REQUIRED', '工作空间 Profile 资料目录已变化，请关闭后核查资料。');
    }
  }
  function get(spaceId, spaceName) {
    ready(); id(spaceId);
    const record = state.records.find(item => item.spaceId === spaceId);
    return record ? clone(record) : { spaceId, profileId: null, revision: 0, profile: defaultProfile(spaceName), bindings: {} };
  }
  function save(input) {
    ready();
    object(input, ['spaceId', 'spaceName', 'expectedRevision', 'profile', 'bindings', 'memberBotIds']);
    const spaceId = id(input.spaceId), expectedRevision = revision(input.expectedRevision), current = state.records.find(item => item.spaceId === spaceId);
    if (typeof input.spaceName !== 'string' || !input.spaceName.trim() || input.spaceName.length > 120 || input.spaceName.includes('\0')) invalid('工作空间名称不正确。');
    if (expectedRevision !== (current ? current.revision : 0)) fail('STALE_REVISION', '工作空间 Profile 已更新，请重新载入后编辑。');
    if (!Array.isArray(input.memberBotIds) || Object.getPrototypeOf(input.memberBotIds) !== Array.prototype || !input.memberBotIds.length ||
        input.memberBotIds.length > 500 || Reflect.ownKeys(input.memberBotIds).length !== input.memberBotIds.length + 1) invalid('空间成员列表不正确。');
    const members = new Set();
    for (let index = 0; index < input.memberBotIds.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(input.memberBotIds, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid('空间成员必须为普通数据。');
      const botId = id(descriptor.value);
      if (members.has(botId)) invalid('空间成员重复。');
      members.add(botId);
    }
    const profile = normalizeProfile(input.profile), assigned = bindings(input.bindings, profile, members);
    if (state.revision === Number.MAX_SAFE_INTEGER || (current && current.revision === Number.MAX_SAFE_INTEGER)) invalid('工作空间 Profile 版本已达上限。');
    const record = { spaceId, profileId: current ? current.profileId : 'profile_' + crypto.randomUUID(),
      revision: (current ? current.revision : 0) + 1, profile, bindings: assigned };
    const next = normalizeDocument({ schema: SCHEMA, revision: state.revision + 1,
      records: current ? state.records.map(item => item.spaceId === spaceId ? record : item) : [...state.records, record] });
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_PROFILE_BYTES) invalid('工作空间 Profile 资料超过大小上限。');
    regularOrMissing(file); regularOrMissing(file + '.bak');
    try {
      // Detect an external replacement before overwriting the acknowledged
      // in-process version. Cooperating callers share the organization lock.
      if (exists(file)) {
        const disk = normalizeDocument(readProfileFile(file));
        if (JSON.stringify(disk) !== JSON.stringify(state)) throw new Error('external edit');
      } else if (state.revision) throw new Error('missing document');
      persist(file, next);
      const fd = fs.openSync(home, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      regularOrMissing(file); regularOrMissing(file + '.bak');
      const saved = normalizeDocument(readProfileFile(file));
      if (JSON.stringify(saved) !== JSON.stringify(next)) throw new Error('unconfirmed write');
      state = next;
    } catch (_) {
      sealed = true;
      fail('WORKSPACE_PROFILE_RECOVERY_REQUIRED', '工作空间 Profile 写入未确认，已停止访问；没有自动恢复旧备份。');
    }
    return clone(record);
  }
  return Object.freeze({ get, save, list() { ready(); return clone(state.records); }, snapshot() { ready(); return clone(state); },
    get revision() { ready(); return state.revision; } });
}

module.exports = { SCHEMA, FILE_NAME, normalizeDocument, openWorkspaceProfileStore };
