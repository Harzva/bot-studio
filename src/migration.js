'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function copyPrivate(source, target) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error('旧数据含符号链接，请手动核对迁移');
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(source)) copyPrivate(path.join(source, name), path.join(target, name));
  } else if (stat.isFile()) {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o600);
  }
}

function selectDataDirectory(appData, env = process.env) {
  if (env.OPENBOT_USERDATA || env.GROKBOT_USERDATA) return { dir: path.resolve(env.OPENBOT_USERDATA || env.GROKBOT_USERDATA), warning: '' };
  const dir = path.join(appData, 'openbot');
  const legacy = path.join(appData, 'grok-bot-desktop');
  if (fs.existsSync(dir) || !fs.existsSync(legacy)) return { dir, warning: '' };
  const stage = dir + '.migration-' + crypto.randomBytes(6).toString('hex');
  try {
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    const documents = ['bots.json', 'config.json', 'secrets.json', 'channels.json', 'tasks.json', 'agent-sessions.json',
      'action-tasks.json', 'tool-history.json', 'agent-health.json', 'execution-host.json'];
    const entries = documents.concat(documents.map((name) => name + '.bak'), ['spaces', 'Partitions', 'vault', 'exports']);
    fs.readdirSync(legacy).forEach((name) => {
      if (documents.some((base) => name.startsWith(base + '.corrupt-'))) entries.push(name);
    });
    for (const name of entries) {
      const source = path.join(legacy, name);
      if (fs.existsSync(source)) copyPrivate(source, path.join(stage, name));
    }
    fs.renameSync(stage, dir);
    return { dir, warning: '' };
  } catch (e) {
    // Preserve both the old data and any partial migration for recovery.
    return { dir: legacy, warning: 'Bot Studio 数据迁移未完成，继续使用旧数据目录：' + e.message };
  }
}

module.exports = { selectDataDirectory, copyPrivate };
