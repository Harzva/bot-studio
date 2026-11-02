'use strict';

const fs = require('node:fs');
const path = require('node:path');
const fail = message => { throw Object.assign(new Error(message), { code: 'BAD_DESKTOP_CONFIG' }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

// Shared by the host supervisor and Node. Addresses remain operator-owned;
// neither a model action nor a renderer request can choose a display or socket.
function validateDesktopConfig(value) {
  if (!plain(value) || value.version !== 1 || !plain(value.runtimes) ||
      Object.keys(value).some(key => !['version', 'runtimes', 'acceptanceVersion'].includes(key))) fail('桌面配置格式无效');
  const sockets = new Set(), identities = new Set();
  for (const [botId, raw] of Object.entries(value.runtimes)) {
    const config = typeof raw === 'string' ? { socketPath: raw } : raw;
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(botId) || !plain(config) ||
        Object.keys(config).some(key => !['socketPath', 'runtimeId', 'workspace'].includes(key)) ||
        typeof config.socketPath !== 'string' || !path.isAbsolute(config.socketPath) ||
        config.socketPath.includes('\0') || Buffer.byteLength(config.socketPath) > 100 ||
        (config.runtimeId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(config.runtimeId)) ||
        (config.workspace !== undefined && (typeof config.workspace !== 'string' || !path.isAbsolute(config.workspace) || config.workspace.includes('\0')))) fail('桌面运行时映射无效');
    const socket = path.resolve(config.socketPath);
    if (sockets.has(socket) || config.runtimeId && identities.has(config.runtimeId)) fail('每个 Bot 需要独立的桌面控制通道和运行时身份');
    sockets.add(socket);
    if (config.runtimeId) identities.add(config.runtimeId);
  }
  return value;
}

function readDesktopConfig(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('桌面配置必须是管理员提供的绝对路径');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536 || (stat.mode & 0o022)) fail('桌面配置须为不可被组或其他用户改写的普通文件');
  return validateDesktopConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

module.exports = { readDesktopConfig, validateDesktopConfig };
