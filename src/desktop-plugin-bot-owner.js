'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { canonical } = require('./desktop-plugin-contract');
const { validBotId } = require('./persistence');

// Only a host-resolved, live Bot and its actual private workspace may own a
// standing authorization. Reuse of the display name, ID or path is insufficient.
function identity(scope, getBot, code, ephemeral) {
  function reject(message) { throw Object.assign(new Error(message), { code }); }
  const bot = getBot?.(scope?.botId);
  const known = Number.isSafeInteger(bot?.createdAt) && bot.createdAt > 0;
  if (!validBotId(scope?.botId) || !bot || bot.id !== scope.botId || bot.deletedAt || bot.archivedAt ||
      (!known && !ephemeral)) {
    reject(code === 'AUTOMATION_OWNER_INVALID'
      ? '无法核对创建身份，旧规则不会自动执行。请切换到有创建记录的本机 Bot 后重新创建规则并确认。'
      : '无法核对当前 Bot 的创建身份，请重新选择 Bot');
  }
  let stat;
  try {
    if (typeof scope.cwd === 'string' && fs.realpathSync(scope.cwd) === scope.cwd) {
      stat = fs.lstatSync(scope.cwd, { bigint: true });
    }
  } catch { /* Never expose native directory names in a worker error. */ }
  if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n)) {
    reject('Bot 目录身份或权限已变化，请重新授权');
  }
  const dir = { root: scope.cwd, dev: String(stat.dev), ino: String(stat.ino) };
  // Keep the v2 Vault and session identity stable across this extraction.
  if (known) ephemeral?.delete(bot);
  else if (!ephemeral.has(bot)) ephemeral.set(bot, randomUUID());
  const value = ['vault-owner-v2', bot.id, known ? bot.createdAt : ephemeral.get(bot), dir, String(stat.birthtimeNs)];
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function botOwnerDigest(scope, getBot, code) {
  return identity(scope, getBot, code);
}

// Short-lived media selections can support an old, undated record. This
// nonce disappears on replacement or restart and never backs a durable grant.
const legacyMediaOwners = new WeakMap();
function mediaOwnerDigest(scope, getBot) {
  return identity(scope, getBot, 'MEDIA_CHANGED', legacyMediaOwners);
}

module.exports = { botOwnerDigest, mediaOwnerDigest };
