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
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const string = (value, max = 120) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : '';
const bodyString = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(0, max) : '';
const rows = value => Array.isArray(value) ? value : [];
function collaborationView(input = {}) {
  const connection = ['connected', 'upgrade-required', 'signed-out', 'unconfigured', 'password-required', 'unavailable', 'loading'].includes(input.connection) ? input.connection : 'unavailable';
  const empty = {connection, account: null, people: [], rooms: [], messages: [], tasks: [], taskProtocol: 0, truncated: false};
  if (!['connected', 'upgrade-required'].includes(connection) || !safeId(input.account?.id)) return empty;
  const account = {id: input.account.id, name: string(input.account.name)};
  const teams = new Map(rows(input.teams).filter(t => safeId(t?.id)).map(t => [t.id, string(t.name)]));
  const memberships = rows(input.members).filter(m => m && safeId(m.id) && safeId(m.accountId) && safeId(m.botId) && teams.has(m.teamId));
  // Membership IDs, never display names, bind a human and their digital BOT.
  const unique = new Map(memberships.map(m => [m.id, m]));
  const rooms = rows(input.rooms).filter(r => r && safeId(r.id) && teams.has(r.teamId)).map(r => ({
    id: r.id, teamId: r.teamId, name: string(r.name), departmentId: r.departmentId || null, membersKnown: Array.isArray(r.members), members: rows(r.members).filter(m => unique.get(m?.id)?.teamId === r.teamId).map(m => ({
      id: m.id, presence: ['online', 'offline'].includes(m.presence) ? m.presence : 'unknown',
      enabled: m.mode?.enabled === true, available: m.mode?.enabled === true && m.mode?.available === true
    }))
  }));
  const roomIds = new Set(rooms.map(r => r.id));
  const people = [...unique.values()].map(m => {
    const shared = rooms.filter(r => r.teamId === m.teamId && (r.membersKnown ? r.members.some(p => p.id === m.id) : !r.departmentId || rows(m.departmentIds).includes(r.departmentId)));
    const modes = shared.map(r => r.members.find(p => p.id === m.id)).filter(Boolean);
    return {id: m.id, accountId: m.accountId, digitalBotId: m.botId, teamId: m.teamId,
      name: string(m.name), teamName: teams.get(m.teamId), isMe: m.accountId === account.id,
      presence: modes.some(p => p.presence === 'online') ? 'online' : modes.length ? 'offline' : 'unknown',
      digitalStatus: modes.some(p => p.available) ? 'available' : modes.some(p => p.enabled) ? 'waiting' : modes.length ? 'off' : 'unknown',
      roomIds: shared.map(r => r.id), digitalRoomId: shared.find(r => r.members.some(p => p.id === m.id && p.available))?.id || shared[0]?.id || null};
  }).sort((a, b) => Number(b.isMe) - Number(a.isMe));
  const messages = rows(input.messages).filter(m => m && safeId(m.id) && roomIds.has(m.roomId) && unique.has(m.memberId) && unique.get(m.memberId).accountId === m.accountId &&
    ['human', 'ai_delegate'].includes(m.actorType)).map(m => ({id: m.id, roomId: m.roomId, memberId: m.memberId,
      actorName: string(m.actorName), actorType: m.actorType, text: bodyString(m.text, 240), ts: Number.isFinite(m.ts) ? m.ts : 0}));
  const tasks = rows(input.tasks).filter(t => t && safeId(t.id) && roomIds.has(t.roomId) && rooms.find(r => r.id === t.roomId)?.teamId === t.teamId && safeId(t.createdBy) && safeId(t.assigneeAccountId) && safeId(t.assigneeMemberId) &&
    ['assigned', 'accepted', 'review', 'done', 'cancelled'].includes(t.status) && Number.isSafeInteger(t.revision)).map(t => ({
      id: t.id, details: t.details === true, handoffMemberIds: rows(t.handoffMemberIds).filter(safeId), roomId: t.roomId, teamId: t.teamId, title: string(t.title, 160), description: bodyString(t.description, 4000),
      createdBy: t.createdBy, createdByName: string(t.createdByName), assigneeAccountId: t.assigneeAccountId,
      assigneeMemberId: t.assigneeMemberId, assigneeName: string(t.assigneeName), status: t.status, revision: t.revision,
      result: bodyString(t.result, 4000), updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : 0,
      history: rows(t.history).slice(-100).map(h => ({action: string(h.action, 32), actorName: string(h.actorName),
        targetName: string(h.targetName), note: bodyString(h.note, 2000), at: Number.isFinite(h.at) ? h.at : 0}))
    }));
  return {connection, account, people: people.slice(0, MAX_BOTS), rooms, messages, tasks,
    taskProtocol: input.taskProtocol === 1 ? 1 : 0, truncated: people.length > MAX_BOTS || input.messagesTruncated === true};
}
module.exports = {botbarView, collaborationView, MAX_BOTS};
