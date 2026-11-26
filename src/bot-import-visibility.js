'use strict';

const DEFAULT_HIDDEN_AGENTS = new Set(['claude', 'claude-code', 'pi']);

// Calculate this while source chat is available, before a config export drops it.
// An array, including an empty one, represents the source's saved sidebar choice.
function importedHiddenBotIds(bots, savedIds, primaryBotId) {
  const candidates = bots.filter(bot => bot && typeof bot.id === 'string' && bot.id !== primaryBotId);
  if (Array.isArray(savedIds)) {
    const candidateIds = new Set(candidates.map(bot => bot.id));
    return [...new Set(savedIds.filter(id => candidateIds.has(id)))];
  }
  const executorBots = candidates.filter(bot => DEFAULT_HIDDEN_AGENTS.has(bot.agent?.id));
  if (!executorBots.length) return undefined;
  return executorBots.filter(bot =>
    !(Array.isArray(bot.messages) && bot.messages.length) &&
    !(Number.isSafeInteger(bot.summary?.upTo) && bot.summary.upTo > 0)).map(bot => bot.id);
}

module.exports = { importedHiddenBotIds };
