'use strict';

// Explicit opt-in only: never start with implicit credentials or an implicit data path.
const fs = require('node:fs');
const path = require('node:path');
const { createPlatformAccountServer } = require('../../src/platform-account-server');

function readPrivateJson(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('invalid private configuration');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || ![0o400, 0o600].includes(s.mode & 0o7777) || s.size > 16384) throw new Error('invalid private configuration');
    const result = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!result || Object.getPrototypeOf(result) !== Object.prototype) throw new Error('invalid private configuration');
    return result;
  } finally { fs.closeSync(fd); }
}

function loadConfig(filename) {
  const config = readPrivateJson(filename);
  const allowed = ['enabled', 'public_origin', 'trusted_proxy', 'port', 'data_dir', 'wechat_config_file', 'rate_limits'];
  if (Object.keys(config).some(key => !allowed.includes(key)) || config.enabled !== true ||
      config.public_origin !== 'https://wave.sh.cn/openbot-account' || config.trusted_proxy !== true || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      typeof config.data_dir !== 'string' || !path.isAbsolute(config.data_dir) ||
      typeof config.wechat_config_file !== 'string' || !path.isAbsolute(config.wechat_config_file)) throw new Error('invalid service configuration');
  const limits = config.rate_limits;
  const rateKeys = ['httpRequests','wechatStart','wechatPoll','wechatCancel','wechatBrowser','githubStart','githubStartGlobal','githubPoll'];
  if (limits !== undefined && (!limits || Object.getPrototypeOf(limits) !== Object.prototype || Object.entries(limits).some(([key,value]) => !rateKeys.includes(key) || !Number.isInteger(value) || value < 1 || value > 12000))) throw new Error('invalid rate limits');
  const wx = readPrivateJson(config.wechat_config_file);
  if (typeof wx.app_id !== 'string' || !/^wx[a-zA-Z0-9]{8,40}$/.test(wx.app_id) ||
      typeof wx.app_secret !== 'string' || !/^[a-zA-Z0-9]{16,128}$/.test(wx.app_secret)) throw new Error('invalid WeChat configuration');
  return { publicOrigin: config.public_origin, port: config.port, dataDir: config.data_dir, appId: wx.app_id, appSecret: wx.app_secret, rateLimits: limits };
}

async function main() {
  const filename = process.env.OPENBOT_ACCOUNT_CONFIG || '/etc/openbot-accounts/config.json';
  const config = loadConfig(filename);
  if (process.argv.length === 3 && process.argv[2] === '--check') { process.stdout.write('Configuration valid\n'); return; }
  if (process.argv.length !== 2) throw new Error('invalid arguments');
  const app = await createPlatformAccountServer({ host: '127.0.0.1', port: config.port, directory: config.dataDir, trustedProxy: true, rateLimits: config.rateLimits,
    wechat: { publicOrigin: config.publicOrigin, appId: config.appId, appSecret: config.appSecret } });
  process.stdout.write('OpenBot account service listening on loopback\n');
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; app.close().then(() => process.exit(0), () => process.exit(1)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (require.main === module) main().catch(() => { process.stderr.write('OpenBot account service configuration or startup failed\n'); process.exitCode = 1; });
module.exports = { loadConfig };
