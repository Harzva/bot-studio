'use strict';

const { validBotId } = require('./persistence');
const SCHEMA = 'openbot.market.installed/1';
const MARKET_ID = /^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const fail = () => Object.assign(new Error('市场安装记录无效，请恢复已核对的备份。'), { code: 'MARKET_RECORD_INVALID' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function fields(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail();
}
function instant(value) {
  return typeof value === 'string' && value.length <= 40 && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
}

// This is the only durable shape. In particular, neither credentials nor
// opaque connector/provider objects can ride along with an installation.
function normalizeMarketInstalled(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) throw fail();
  const ids = new Set(), botIds = new Set();
  return value.map(record => {
    fields(record, ['schema', 'id', 'kind', 'version', 'installedAt', 'updatedAt', 'bots', 'declaredPermissions', 'times']);
    if (record.schema !== SCHEMA || !MARKET_ID.test(record.id) || ids.has(record.id) ||
        !['template', 'bundle'].includes(record.kind) || !VERSION.test(record.version) ||
        !instant(record.installedAt) || record.updatedAt !== undefined && !instant(record.updatedAt) ||
        !Array.isArray(record.bots) || !record.bots.length || record.bots.length > 200 ||
        record.times !== undefined && (!Number.isSafeInteger(record.times) || record.times < 1)) throw fail();
    ids.add(record.id);
    const templates = new Set();
    const bots = record.bots.map(bot => {
      fields(bot, ['botId', 'templateId', 'templateVersion', 'role']);
      if (!validBotId(bot.botId) || botIds.has(bot.botId) || !MARKET_ID.test(bot.templateId) ||
          templates.has(bot.templateId) || !VERSION.test(bot.templateVersion) ||
          !['lead', 'member'].includes(bot.role)) throw fail();
      botIds.add(bot.botId); templates.add(bot.templateId);
      return { botId: bot.botId, templateId: bot.templateId, templateVersion: bot.templateVersion, role: bot.role };
    });
    fields(record.declaredPermissions, ['tools', 'container', 'screen']);
    if (Object.values(record.declaredPermissions).some(value => typeof value !== 'boolean')) throw fail();
    const declaredPermissions = Object.fromEntries(['tools', 'container', 'screen'].map(key => [key, record.declaredPermissions[key] === true]));
    return { schema: SCHEMA, id: record.id, kind: record.kind, version: record.version,
      installedAt: record.installedAt, bots, declaredPermissions, times: record.times ?? 1,
      ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }) };
  });
}

// A Bot ID is reusable after deletion. Revoke the entire installation when
// any recorded member disappears, before an unrelated import can reuse it.
// Surviving members remain ordinary Bots; this function never edits them.
function pruneMarketInstalled(value, bots) {
  const records = normalizeMarketInstalled(value);
  if (!Array.isArray(bots)) throw fail();
  const alive = new Set(bots.map(bot => bot?.id));
  return records.filter(record => record.bots.every(member => alive.has(member.botId)));
}

module.exports = { normalizeMarketInstalled, pruneMarketInstalled, MARKET_ID, MARKET_VERSION: VERSION };
