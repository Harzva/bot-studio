'use strict';

const { validBotId } = require('./persistence');

// All entry points read the same explicit role assignment. Selection, array
// order and a matching display name are never evidence of a primary Bot.
function primaryIdentity(state) {
  const unavailable = primaryStatus => ({ primaryBotId: null, primaryBot: null, primaryStatus });
  if (!state || state.primaryBotId === undefined || state.primaryBotId === null || state.primaryBotId === '') return unavailable('unconfigured');
  if (!validBotId(state.primaryBotId)) return unavailable('invalid');
  const matches = (Array.isArray(state.bots) ? state.bots : []).filter(bot => bot && bot.id === state.primaryBotId);
  if (!matches.length) return unavailable('missing');
  if (matches.length !== 1) return unavailable('ambiguous');
  const bot = matches[0];
  return { primaryBotId: bot.id, primaryBot: { id: bot.id, name: String(bot.name || bot.id).slice(0, 120) }, primaryStatus: 'ready' };
}

module.exports = { primaryIdentity };
