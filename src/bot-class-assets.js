'use strict';

// This private sidecar belongs to the already-locked organization owner.
// It stores only explicitly published declarations, never class private state.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validBotId, writeJson } = require('./persistence');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');
const { normalizeBotSettings } = require('./workspace-bot-instance');

const LEGACY_SCHEMA = 'openbot.bot-class-assets/1';
const SCHEMA = 'openbot.bot-class-assets/2';
const FILE_NAME = 'bot-class-assets.json';
const LIMITS = Object.freeze({ classes: 500, versions: 32, knowledge: 32, title: 120,
  text: 8000, releaseBytes: 96 * 1024, bytes: MAX_PROFILE_BYTES });
const clone = value => JSON.parse(JSON.stringify(value));
function failure(code, message, details) { return Object.assign(new Error(message), { code }, details); }
function fail(code, message, details) { throw failure(code, message, details); }
function invalid(message) { fail('CLASS_ASSETS_INVALID', message); }
function object(value, allowed, required = allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('共享资产必须是普通数据对象。');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) invalid('共享资产含有不支持或缺失的字段。');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}
function array(value, maximum, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maximum ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid(label + ' 必须是有界普通列表。');
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid(label + ' 不能包含访问器或空项。');
    return descriptor.value;
  });
}
function id(value) {
  if (!validBotId(value)) invalid('Bot 类或共享条目标识无效。');
  return value;
}
function revision(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid('共享资产版本无效。');
  return value;
}
function text(value, maximum, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) invalid(label + ' 为空、格式错误或超过长度上限。');
  return value;
}
function normalizeContent(input) {
  const raw = object(input, ['knowledge', 'skills']), seen = new Set();
  const knowledge = array(raw.knowledge, LIMITS.knowledge, '共享知识').map(value => {
    const entry = object(value, ['id', 'title', 'text']), entryId = id(entry.id);
    if (seen.has(entryId)) invalid('共享知识标识重复。');
    seen.add(entryId);
    return { id: entryId, title: text(entry.title, LIMITS.title, '共享知识标题').trim(), text: text(entry.text, LIMITS.text, '共享知识正文') };
  });
  let skills;
  try { skills = normalizeBotSettings({ skills: raw.skills }, { partial: true }).skills; }
  catch (_) { invalid('共享技能必须是有界的 id/name/desc 声明，不能携带路径、凭据或权限。'); }
  const content = { knowledge, skills };
  if (Buffer.byteLength(JSON.stringify(content)) > LIMITS.releaseBytes) invalid('单个共享资产版本超过 96 KiB 上限。');
  return content;
}
function releaseDigest(botId, version, content) {
  return createHash('sha256').update(JSON.stringify({ botId, version, knowledge: content.knowledge, skills: content.skills })).digest('hex');
}
function normalizeDocument(input) {
  const raw = object(input, ['schema', 'revision', 'records']);
  if (![SCHEMA, LEGACY_SCHEMA].includes(raw.schema)) invalid('不支持这个类共享资产存储版本。');
  const legacy = raw.schema === LEGACY_SCHEMA;
  const documentRevision = revision(raw.revision), seen = new Set();
  let totalRevision = 0;
  const records = array(raw.records, LIMITS.classes, '类共享资产记录').map(value => {
    const record = object(value, legacy ? ['botId', 'revision', 'latestVersion', 'releases'] :
      ['botId', 'revision', 'latestVersion', 'defaultVersion', 'releases']), botId = id(record.botId);
    if (seen.has(botId)) invalid('Bot 类共享资产身份重复。');
    seen.add(botId);
    const recordRevision = revision(record.revision, 1), latestVersion = revision(record.latestVersion, 1);
    const releases = array(record.releases, LIMITS.versions, '类共享资产版本').map((value, index) => {
      const item = object(value, legacy ? ['version', 'digest', 'revoked', 'knowledge', 'skills'] :
        ['version', 'digest', 'revoked', 'optional', 'knowledge', 'skills']);
      const version = revision(item.version, 1);
      if (version !== index + 1 || typeof item.revoked !== 'boolean' || (!legacy && typeof item.optional !== 'boolean')) invalid('类共享资产版本关系无效。');
      const content = normalizeContent({ knowledge: item.knowledge, skills: item.skills });
      const digest = releaseDigest(botId, version, content);
      if (typeof item.digest !== 'string' || item.digest !== digest) invalid('类共享资产内容指纹不一致。');
      return { version, digest, revoked: item.revoked, optional: legacy ? false : item.optional, ...content };
    });
    if (!releases.length || latestVersion !== releases.length ||
        recordRevision !== releases.length + releases.filter(item => item.revoked).length || recordRevision > documentRevision) {
      invalid('类共享资产目录版本关系无效。');
    }
    // Reading v1 projects its old latest-or-zero selection policy in memory.
    // No file is rewritten until the next explicit mutation commits v2.
    const defaultVersion = legacy ? (releases.at(-1).revoked ? 0 : latestVersion) : revision(record.defaultVersion);
    const lastDefault = releases.findLast(item => !item.optional);
    if (defaultVersion !== (lastDefault?.version || 0) &&
        !(defaultVersion === 0 && lastDefault?.revoked)) invalid('类共享资产默认版本关系无效。');
    totalRevision += recordRevision;
    if (!Number.isSafeInteger(totalRevision)) invalid('类共享资产总版本无效。');
    return { botId, revision: recordRevision, latestVersion, defaultVersion, releases };
  });
  if (totalRevision !== documentRevision) invalid('类共享资产存储版本关系无效。');
  return { schema: SCHEMA, revision: documentRevision, records };
}
function exists(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function stamp(stat) { return stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'); }
function regularOrMissing(file) {
  const stat = exists(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    fail('CLASS_ASSETS_UNSAFE_FILE', '类共享资产必须存放于本人拥有的私有普通文件。');
  }
  return stat;
}
function privateDirectory(home) {
  const stat = exists(home);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    fail('CLASS_ASSETS_UNSAFE_FILE', '类共享资产目录必须为本人拥有的私有目录。');
  }
  return stat;
}

function createBotClassAssetsStore({ home, assertOpen = () => {}, persist = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') || typeof assertOpen !== 'function' || typeof persist !== 'function') {
    invalid('需要明确的类共享资产目录与同步宿主存储接口。');
  }
  const file = path.join(home, FILE_NAME), directory = privateDirectory(home);
  let state = { schema: SCHEMA, revision: 0, records: [] }, sealed = false, closed = false;
  let mainStamp = stamp(regularOrMissing(file)), backupStamp = stamp(regularOrMissing(file + '.bak'));
  function hostOpen() {
    const allowed = assertOpen();
    if (allowed && typeof allowed.then === 'function') {
      Promise.resolve(allowed).catch(() => {});
      invalid('类共享资产宿主检查必须同步完成。');
    }
    if (allowed === false) fail('CLASS_ASSETS_CLOSED', '类共享资产宿主未打开。');
  }
  hostOpen();
  if (mainStamp) {
    try {
      state = normalizeDocument(readProfileFile(file));
      if (mainStamp !== stamp(regularOrMissing(file)) || backupStamp !== stamp(regularOrMissing(file + '.bak'))) throw new Error('changed during read');
    } catch (_) { fail('CLASS_ASSETS_RECOVERY_REQUIRED', '无法确认类共享资产记录；没有自动恢复旧备份。'); }
  } else if (backupStamp) fail('CLASS_ASSETS_RECOVERY_REQUIRED', '类共享资产主文件缺失但备份存在；没有自动恢复旧版本。');

  function sameDirectory() {
    const current = privateDirectory(home);
    return current.ino === directory.ino && current.dev === directory.dev;
  }
  function readDisk() {
    const before = regularOrMissing(file), backup = regularOrMissing(file + '.bak');
    if (!before) return { value: null, mainStamp: null, backupStamp: stamp(backup) };
    const value = normalizeDocument(readProfileFile(file));
    if (stamp(before) !== stamp(regularOrMissing(file)) || stamp(backup) !== stamp(regularOrMissing(file + '.bak'))) throw new Error('changed during read');
    return { value, mainStamp: stamp(before), backupStamp: stamp(backup) };
  }
  function ready() {
    if (closed) fail('CLASS_ASSETS_CLOSED', '类共享资产存储已关闭。');
    if (sealed) fail('CLASS_ASSETS_RECOVERY_REQUIRED', '类共享资产存储已封闭，请关闭后核查资料。');
    hostOpen();
    try {
      if (!sameDirectory()) throw new Error('directory changed');
      const disk = readDisk();
      if (mainStamp !== disk.mainStamp || backupStamp !== disk.backupStamp ||
          (disk.value ? JSON.stringify(disk.value) !== JSON.stringify(state) : state.revision !== 0)) throw new Error('external edit');
    } catch (_) {
      sealed = true;
      fail('CLASS_ASSETS_RECOVERY_REQUIRED', '类共享资产已在宿主之外变化，已停止访问；没有覆盖外部改动。');
    }
  }
  function commit(records) {
    ready();
    if (state.revision === Number.MAX_SAFE_INTEGER) invalid('类共享资产存储版本已达上限。');
    const next = normalizeDocument({ schema: SCHEMA, revision: state.revision + 1, records });
    if (Buffer.byteLength(JSON.stringify(next, null, 2) + '\n') > LIMITS.bytes) invalid('类共享资产存储超过 16 MiB 上限。');
    try {
      const result = persist(file, next);
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw new Error('asynchronous persist');
      }
      const fd = fs.openSync(home, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (!sameDirectory()) throw new Error('directory changed');
      const disk = readDisk();
      if (!disk.value || JSON.stringify(disk.value) !== JSON.stringify(next)) throw new Error('unconfirmed write');
      state = disk.value; mainStamp = disk.mainStamp; backupStamp = disk.backupStamp;
    } catch (_) {
      sealed = true;
      let commitState = 'unknown';
      try {
        if (sameDirectory()) {
          const disk = readDisk();
          if (disk.value && JSON.stringify(disk.value) === JSON.stringify(next)) commitState = 'observed-on-disk';
          else if (disk.value ? JSON.stringify(disk.value) === JSON.stringify(state) : state.revision === 0 && disk.backupStamp === null) commitState = 'not-applied';
        }
      } catch (_) {}
      fail('CLASS_ASSETS_RECOVERY_REQUIRED', '类共享资产写入未确认，已停止访问；请核对实际状态，不要直接重试发布。', {
        readbackRequired: true, commitUncertain: true, commitState,
        ...(commitState === 'unknown' ? {} : { committed: commitState === 'observed-on-disk' })
      });
    }
  }
  function find(botId) { return state.records.find(item => item.botId === botId); }
  function catalogProjection(botId, record) {
    return { botId, revision: record?.revision || 0, latestVersion: record?.latestVersion || 0, defaultVersion: record?.defaultVersion || 0,
      releases: (record?.releases || []).map(item => ({ version: item.version, digest: item.digest,
        revoked: item.revoked, optional: item.optional, skillCount: item.skills.length, knowledgeCount: item.knowledge.length })) };
  }
  function catalog(botId) { ready(); id(botId); return catalogProjection(botId, find(botId)); }
  function release(input) {
    ready(); const raw = object(input, ['botId', 'version']), botId = id(raw.botId), version = revision(raw.version);
    if (version === 0) return null;
    const item = find(botId)?.releases.find(item => item.version === version);
    if (!item) fail('CLASS_ASSETS_NOT_FOUND', '没有这个 Bot 类共享资产版本。');
    if (item.revoked) fail('CLASS_ASSETS_REVOKED', '这个 Bot 类共享资产版本已撤回，请明确选择可用版本。');
    return { botId, ...clone(item) };
  }
  function publishRelease(input, optional) {
    ready(); const raw = object(input, ['botId', 'expectedRevision', 'knowledge', 'skills']);
    const botId = id(raw.botId), expectedRevision = revision(raw.expectedRevision), current = find(botId);
    if (expectedRevision !== (current?.revision || 0)) fail('STALE_REVISION', '类共享资产目录已变化，请重新读取。');
    if (!current && state.records.length >= LIMITS.classes || current && current.releases.length >= LIMITS.versions) invalid('类共享资产数量或版本数量已达上限。');
    const content = normalizeContent({ knowledge: raw.knowledge, skills: raw.skills }), version = (current?.latestVersion || 0) + 1;
    const item = { version, digest: releaseDigest(botId, version, content), revoked: false, optional, ...content };
    const record = { botId, revision: (current?.revision || 0) + 1, latestVersion: version, defaultVersion: optional ? (current?.defaultVersion || 0) : version,
      releases: [...(current?.releases || []), item] };
    commit(current ? state.records.map(value => value === current ? record : value) : [...state.records, record]);
    return { ...catalogProjection(botId, record), version, release: { botId, ...clone(item) }, committed: true };
  }
  function publish(input) { return publishRelease(input, false); }
  function publishOptional(input) { return publishRelease(input, true); }
  function withdraw(input) {
    ready(); const raw = object(input, ['botId', 'expectedRevision', 'version']);
    const botId = id(raw.botId), expectedRevision = revision(raw.expectedRevision), version = revision(raw.version, 1), current = find(botId);
    if (expectedRevision !== (current?.revision || 0)) fail('STALE_REVISION', '类共享资产目录已变化，请重新读取。');
    const item = current?.releases.find(item => item.version === version);
    if (!item) fail('CLASS_ASSETS_NOT_FOUND', '没有这个 Bot 类共享资产版本。');
    if (item.revoked) fail('CLASS_ASSETS_REVOKED', '这个 Bot 类共享资产版本已经撤回。');
    const record = { ...current, revision: current.revision + 1,
      releases: current.releases.map(value => value === item ? { ...value, revoked: true } : value) };
    commit(state.records.map(value => value === current ? record : value));
    return { ...catalogProjection(botId, record), version, committed: true };
  }
  return Object.freeze({ catalog, release, publish, publishOptional, withdraw, assertIntact: ready,
    get revision() { ready(); return state.revision; },
    close() { closed = true; } });
}

module.exports = { SCHEMA, FILE_NAME, LIMITS, normalizeContent, normalizeDocument, createBotClassAssetsStore };
