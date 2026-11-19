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
  const allowed = ['enabled', 'public_origin', 'trusted_proxy', 'port', 'data_dir', 'wechat_config_file', 'casdoor_config_file', 'rate_limits', 'profile_sharing', 'transcript_sharing', 'guest_rooms', 'guest_room_games'];
  if (Object.keys(config).some(key => !allowed.includes(key)) || config.enabled !== true ||
      config.public_origin !== 'https://wave.sh.cn/openbot-account' || config.trusted_proxy !== true || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      typeof config.data_dir !== 'string' || !path.isAbsolute(config.data_dir) ||
      (config.profile_sharing !== undefined && typeof config.profile_sharing !== 'boolean') ||
      (config.transcript_sharing !== undefined && typeof config.transcript_sharing !== 'boolean') ||
      (config.guest_rooms !== undefined && typeof config.guest_rooms !== 'boolean') ||
      (config.guest_room_games !== undefined && typeof config.guest_room_games !== 'boolean') ||
      (config.guest_room_games === true && config.guest_rooms !== true) ||
      typeof config.wechat_config_file !== 'string' || !path.isAbsolute(config.wechat_config_file)) throw new Error('invalid service configuration');
  const limits = config.rate_limits;
  const rateKeys = ['httpRequests','wechatStart','wechatPoll','wechatCancel','wechatBrowser',
    'casdoorStart','casdoorPoll','casdoorCancel','casdoorBrowser','githubStart','githubStartGlobal','githubPoll'];
  if (limits !== undefined && (!limits || Object.getPrototypeOf(limits) !== Object.prototype || Object.entries(limits).some(([key,value]) => !rateKeys.includes(key) || !Number.isInteger(value) || value < 1 || value > 12000))) throw new Error('invalid rate limits');
  const wx = readPrivateJson(config.wechat_config_file);
  if (typeof wx.app_id !== 'string' || !/^wx[a-zA-Z0-9]{8,40}$/.test(wx.app_id) ||
      typeof wx.app_secret !== 'string' || !/^[a-zA-Z0-9]{16,128}$/.test(wx.app_secret)) throw new Error('invalid WeChat configuration');
  let casdoor = null;
  if (config.casdoor_config_file !== undefined) {
    if (typeof config.casdoor_config_file !== 'string' || !path.isAbsolute(config.casdoor_config_file)) throw new Error('invalid Casdoor configuration');
    const oidc = readPrivateJson(config.casdoor_config_file);
    if (Object.keys(oidc).some(key => !['issuer', 'client_id', 'client_secret', 'token_endpoint_auth'].includes(key)) ||
        typeof oidc.issuer !== 'string' || !/^https:\/\/[^/]+\/casdoor$/.test(oidc.issuer) ||
        typeof oidc.client_id !== 'string' || !oidc.client_id || oidc.client_id.length > 512 || /\s|[\u0000-\u001f\u007f]/.test(oidc.client_id) ||
        typeof oidc.client_secret !== 'string' || !oidc.client_secret || oidc.client_secret.length > 4096 || /[\r\n]/.test(oidc.client_secret) ||
        oidc.token_endpoint_auth !== undefined && !['client_secret_post', 'client_secret_basic'].includes(oidc.token_endpoint_auth)) {
      throw new Error('invalid Casdoor configuration');
    }
    casdoor = {
      issuer: oidc.issuer,
      clientId: oidc.client_id,
      clientSecret: oidc.client_secret,
      tokenEndpointAuth: oidc.token_endpoint_auth || 'client_secret_post',
    };
  }
  return { publicOrigin: config.public_origin, port: config.port, dataDir: config.data_dir,
    appId: wx.app_id, appSecret: wx.app_secret, casdoor, rateLimits: limits, profileSharing: config.profile_sharing === true,
    transcriptSharing: config.transcript_sharing === true, guestRooms: config.guest_rooms === true, guestRoomGames: config.guest_room_games === true };
}

async function main() {
  const filename = process.env.OPENBOT_ACCOUNT_CONFIG || '/etc/openbot-accounts/config.json';
  const config = loadConfig(filename);
  if (process.argv.length === 3 && process.argv[2] === '--check') { process.stdout.write('Configuration valid\n'); return; }
  if (process.argv.length !== 2) throw new Error('invalid arguments');
  const app = await createPlatformAccountServer({ host: '127.0.0.1', port: config.port, directory: config.dataDir, trustedProxy: true, rateLimits: config.rateLimits,
    profileSharing: config.profileSharing, transcriptSharing: config.transcriptSharing, guestRooms: config.guestRooms, guestRoomGames: config.guestRoomGames,
    ...(config.casdoor ? { casdoor: { ...config.casdoor, publicOrigin: config.publicOrigin } } : {}),
    wechat: { publicOrigin: config.publicOrigin, appId: config.appId, appSecret: config.appSecret } });
  process.stdout.write('OpenBot account service listening on loopback\n');
  let stopping = false;
  const stop = () => { if (stopping) return; stopping = true; app.close().then(() => process.exit(0), () => process.exit(1)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (require.main === module) main().catch(() => { process.stderr.write('OpenBot account service configuration or startup failed\n'); process.exitCode = 1; });
module.exports = { loadConfig };
