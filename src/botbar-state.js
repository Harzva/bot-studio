'use strict';
const {companionView} = require('./companion-window');
const {validBotId} = require('./persistence');
const {normalizeHiddenBotIds} = require('./bot-scope');
const MAX_BOTS = 512;

// Reuse the companion's explicit projection and status precedence. Never forward
// BOT configuration, transcripts, task arguments, workspace paths or credentials.
function botbarView(state = {}, tasks = [], live = new Map(), approvals = new Map(), outcomes = new Map()) {
  state = state || {};
  const hidden = new Set(normalizeHiddenBotIds(state));
  const all = (Array.isArray(state.bots) ? state.bots : []).filter(bot => bot && validBotId(bot.id) && !hidden.has(bot.id));
  const seen = new Set();
  const bots = all.filter(bot => !seen.has(bot.id) && seen.add(bot.id)).slice(0, MAX_BOTS).map(bot => {
    const view = companionView({...state, activeId: bot.id}, tasks, live, approvals, outcomes);
    const {id, name, avatar, color} = view.bot;
    return {id, name, avatar, color, status: view.presence.status,
      activeCount: view.activity.activeCount, waitingCount: view.activity.waitingCount, taskCount: view.activity.taskCount};
  });
  return {bots, total: new Set(all.map(b => b.id)).size, truncated: new Set(all.map(b => b.id)).size > bots.length,
    activeId: bots.some(b => b.id === state.activeId) ? state.activeId : null};
}
module.exports = {botbarView, MAX_BOTS};
