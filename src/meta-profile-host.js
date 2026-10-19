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

function assertDshProfilesExportable(home, botIds) {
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

function retainedRecords(home) {
  const ids = new Set(), tasks = [];
  // Fixed, existing host records only. Nothing here is copied into a profile.
  const names = ['tasks.json', 'node-execution.json', 'external/gateway.json', 'channels.json',
    'agent-sessions.json', 'agent-health.json', 'action-tasks.json', 'tool-history.json'];
  for (const name of names) {
    const file = path.join(home, name);
    let value;
    try {
      // Reject a symlink directory as well as a symlink file.
      if (name.includes('/') && fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw new Error('link');
      fs.lstatSync(file);
      value = readProfileFile(file);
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

module.exports = { readProfileFile, reservedBotIds, retainedRecords, assertDshProfilesExportable, MAX_PROFILE_BYTES };
