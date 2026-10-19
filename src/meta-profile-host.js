'use strict';

// Host-side file boundaries for the portable, pure Meta Profile serializer.
const fs = require('node:fs');
const path = require('node:path');
const { validBotId } = require('./persistence');
const MAX_PROFILE_BYTES = 16 * 1024 * 1024;

function readProfileFile(file) {
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_PROFILE_BYTES) throw new Error('type');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES || stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('size');
    // Read through this descriptor, bounded even if another writer grows it.
    const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let size = 0, count;
    while (size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size, null))) size += count;
    if (size > MAX_PROFILE_BYTES) throw new Error('size');
    return JSON.parse(buffer.subarray(0, size).toString('utf8'));
  } catch (_) {
    throw new Error('无法读取配置文件：请选择不超过 16 MB 的有效 JSON 普通文件。');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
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
  return Array.from(ids);
}

module.exports = { readProfileFile, reservedBotIds, retainedRecords, MAX_PROFILE_BYTES };
