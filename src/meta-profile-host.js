'use strict';

// Host-side file boundaries for the portable, pure Meta Profile serializer.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validBotId } = require('./persistence');
const MAX_PROFILE_BYTES = 16 * 1024 * 1024;
const MAX_DSH_PROFILE_BYTES = 1024 * 1024;

function readBoundedJson(file, maximum) {
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw new Error('type');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum || stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('size');
    // Read through this descriptor, bounded even if another writer grows it.
    const buffer = Buffer.alloc(maximum + 1);
    let size = 0, count;
    while (size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size, null))) size += count;
    if (size > maximum) throw new Error('size');
    return JSON.parse(buffer.subarray(0, size).toString('utf8'));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readProfileFile(file) {
  try { return readBoundedJson(file, MAX_PROFILE_BYTES); }
  catch (_) {
    throw new Error('无法读取配置文件：请选择不超过 16 MB 的有效 JSON 普通文件。');
  }
}

// v1 has no organization/membership representation. Refuse an incomplete
// "all Bot configuration" export before a destination file is ever written.
function assertOrgWorkspaceCompatibility(home, nextState) {
  const unsupported = () => nextState
    ? Object.assign(new Error('已有工作空间绑定了主 Bot 与成员，暂不能更换主 Bot 或删除空间成员；导入配置时请保留当前主 Bot。'), { code: 'ORG_CONFIGURATION_IN_USE' })
    : Object.assign(new Error('Meta Profile v1 尚不能迁移工作空间配置，请保留原机资料；没有生成不完整的迁移文件。'), { code: 'ORG_META_PROFILE_UNSUPPORTED' });
  const exists = file => {
    try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  try {
    const nested = path.join(home, 'org-workspaces');
    const entry = exists(nested);
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('type');
    for (const dir of entry ? [home, nested] : [home]) {
      const file = path.join(dir, 'organization-memory.json');
      const before = exists(file), backup = exists(file + '.bak');
      if (!before) { if (backup) throw new Error('recovery'); continue; }
      // Lazy import avoids the store's bounded-reader dependency cycle.
      const saved = require('./org-memory-store').normalizeSnapshot(readBoundedJson(file, MAX_PROFILE_BYTES));
      if (nextState) {
        const alive = new Set(nextState.bots.map(bot => bot.id));
        if (nextState.primaryBotId !== saved.organization.primaryBotId ||
            saved.organization.spaces.some(space => space.memberBotIds.some(botId => !alive.has(botId)))) throw new Error('identity');
      } else if (saved.organization.spaces.length) throw new Error('unsupported');
      const after = exists(file);
      if (!after || after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('changed');
    }
    if (entry) {
      const after = exists(nested);
      if (!after || after.isSymbolicLink() || !after.isDirectory() || after.ino !== entry.ino || after.dev !== entry.dev) throw new Error('changed');
    }
  } catch (_) { throw unsupported(); }
}

function assertDshProfilesExportable(home, botIds) {
  assertOrgWorkspaceCompatibility(home);
  const unsupported = () => Object.assign(new Error('Meta Profile v1 仅支持默认 DSH 配置，无法迁移现有的自定义或无效 DSH 环境。'), { code: 'DSH_META_PROFILE_UNSUPPORTED' });
  const dsh = path.join(home, 'dsh');
  let root;
  try { root = fs.lstatSync(dsh); }
  catch (error) { if (error.code === 'ENOENT') return; throw unsupported(); }
  try {
    if (!root.isDirectory() || root.isSymbolicLink() || !Array.isArray(botIds) || botIds.some(id => !validBotId(id))) throw new Error('type');
    fs.accessSync(dsh, fs.constants.R_OK | fs.constants.X_OK);
    const rootDir = fs.realpathSync(dsh);
    for (const botId of new Set(botIds)) {
      const env = path.join(dsh, botId);
      let entry;
      try { entry = fs.lstatSync(env); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('type');
      const saved = readBoundedJson(path.join(env, 'profile.json'), MAX_DSH_PROFILE_BYTES);
      const keys = ['schema', 'dshVersion', 'botId', 'profileName', 'envDir', 'homeDir', 'dshHome', 'workDir', 'profileDir',
        'configuration', 'plugins', 'disabledPlugins', 'capabilities', 'allowedTools', 'revision'];
      if (!saved || Array.isArray(saved) || Object.keys(saved).some(key => !keys.includes(key))
        || saved.schema !== 1 || saved.botId !== botId || saved.profileName !== botId
        || typeof saved.dshVersion !== 'string' || !saved.dshVersion.trim() || saved.dshVersion.length > 120 || !/^[a-f0-9]{64}$/.test(saved.revision || '')) throw new Error('identity');
      const configuration = saved.configuration;
      if (!configuration || Array.isArray(configuration) || Object.keys(configuration).length !== 2
        || !Object.hasOwn(configuration, 'plugins') || !Object.hasOwn(configuration, 'capabilityIds')
        || !Array.isArray(configuration.plugins) || configuration.plugins.length || configuration.capabilityIds !== null) throw new Error('configuration');
      for (const key of ['plugins', 'disabledPlugins', 'capabilities', 'allowedTools']) if (!Array.isArray(saved[key]) || saved[key].length) throw new Error('configuration');
      const envDir = path.join(rootDir, botId), homeDir = path.join(envDir, 'home'), dshHome = path.join(homeDir, 'dsh');
      const paths = { envDir, homeDir, dshHome, workDir: path.join(envDir, 'workspace'), profileDir: path.join(dshHome, 'profiles', botId) };
      for (const [key, value] of Object.entries(paths)) if (saved[key] !== value) throw new Error('paths');
      // Check the saved default descriptor without loading the runtime/catalog.
      const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
      const { revision, ...manifest } = saved;
      if (createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex') !== revision) throw new Error('revision');
      const after = fs.lstatSync(env);
      if (!after.isDirectory() || after.isSymbolicLink() || after.ino !== entry.ino || after.dev !== entry.dev) throw new Error('changed');
    }
    const after = fs.lstatSync(dsh);
    if (!after.isDirectory() || after.isSymbolicLink() || after.ino !== root.ino || after.dev !== root.dev) throw new Error('changed');
  } catch (_) { throw unsupported(); }
}

function retainedRecords(home, { taskOwner } = {}) {
  const ids = new Set(), tasks = [];
  if (!taskOwner) {
    const { createProfileOwnerStore, PROFILE_SCHEMA, readProfileMarker } = require('./profile-owner-integrity');
    if (readProfileMarker(home)?.schema === PROFILE_SCHEMA) taskOwner = createProfileOwnerStore({ home, owner: 'taskboard' });
  }
  // Fixed, existing host records only. Nothing here is copied into a profile.
  const names = ['tasks.json', 'node-execution.json', 'external/gateway.json', 'channels.json',
    'agent-sessions.json', 'agent-health.json', 'action-tasks.json', 'tool-history.json'];
  for (const name of names) {
    const file = path.join(home, name);
    let value;
    try {
      if (name === 'tasks.json' && taskOwner) {
        value = taskOwner.read();
      } else {
        // Reject a symlink directory as well as a symlink file.
        if (name.includes('/') && fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw new Error('link');
        fs.lstatSync(file);
        value = readProfileFile(file);
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new Error('无法安全检查现有执行记录，请先修复数据目录。');
    }
    if (name === 'tasks.json' || name === 'node-execution.json' || name === 'external/gateway.json') {
      const list = Array.isArray(value) ? value : name === 'external/gateway.json' ? value.jobs : value.tasks;
      if (!Array.isArray(list)) throw new Error('现有任务记录格式无效，请先修复数据目录。');
      tasks.push(...list);
    }
    if (name === 'channels.json' && value?.bots) for (const id of Object.keys(value.bots)) if (validBotId(id)) ids.add(id);
    if (name === 'agent-sessions.json' && value?.sessions) for (const key of Object.keys(value.sessions)) {
      const match = /^(?:desktop:([^:]+)|telegram:([^:]+):.+)$/.exec(key);
      const id = match && (match[1] || match[2]);
      if (validBotId(id)) ids.add(id);
    }
    let budget = 500000;
    function visit(item, depth) {
      if (!item || typeof item !== 'object') return;
      if (depth > 64 || --budget < 0) throw new Error('现有执行记录过大，请先归档后再迁移。');
      for (const [key, val] of Object.entries(item)) {
        if (['botId', 'delegatorBotId', 'fromBotId', 'toBotId'].includes(key) && validBotId(val)) ids.add(val);
        if (val && typeof val === 'object') visit(val, depth + 1);
      }
    }
    visit(value, 0);
  }
  return { botIds: Array.from(ids), tasks };
}

function reservedBotIds(home, secretData, tasks) {
  const ids = new Set(Object.keys(secretData || {}).filter(validBotId));
  for (const task of tasks || []) if (validBotId(task && task.botId)) ids.add(task.botId);
  const spaces = path.join(home, 'spaces');
  try {
    if (fs.lstatSync(spaces).isSymbolicLink()) throw new Error('link');
    for (const entry of fs.readdirSync(spaces, { withFileTypes: true })) {
      if (validBotId(entry.name)) ids.add(entry.name);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法安全检查现有 Bot 空间，请先修复数据目录。');
  }
  const dsh = path.join(home, 'dsh');
  let root;
  try { root = fs.lstatSync(dsh); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法安全检查现有 DSH 环境，请先修复数据目录。');
  }
  if (root) {
    try {
      if (root.isSymbolicLink() || !root.isDirectory()) throw new Error('type');
      // Reserve every valid direct name, including files and symlinks. Never
      // inspect a private profile, session, plugin or symlink target.
      for (const entry of fs.readdirSync(dsh, { withFileTypes: true })) if (validBotId(entry.name)) ids.add(entry.name);
    } catch (_) { throw new Error('无法安全检查现有 DSH 环境，请先修复数据目录。'); }
  }
  return Array.from(ids);
}

module.exports = { readBoundedJson, readProfileFile, reservedBotIds, retainedRecords, assertDshProfilesExportable, assertOrgWorkspaceCompatibility, MAX_PROFILE_BYTES };
