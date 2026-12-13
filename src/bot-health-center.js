'use strict';

// Fleet-level health for every Bot: a cheap static grade plus optional real
// model probes ("你好" reply and a tool call). Results are keyed by the exact
// model configuration so 40 Bots that share one provider/model do not send 40
// identical paid requests. No key, URL query or response body is persisted.

const crypto = require('crypto');
const path = require('path');
const { readJson, writeJson } = require('./persistence');
const { readAccounting, normalizeUsage } = require('./usage-accounting');
const { activityId } = require('./bot-activity-host');
const { normalizeOrganization } = require('./organization-scopes');
const { redactSecrets } = require('./secret-redactor');
const OpenBotPersonality = require('../renderer/openbot-personality');

const ACTIVITY_SOURCES = Object.freeze(['chat', 'task', 'space', 'meeting', 'agent', 'feishu', 'telegram', 'wechat']);
const MAX_SPACES = 100;
const TOP_SPACES = 3;

function cleanSpaceName(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : '';
}

// Organization spaces (工作空间) are the classification the desktop owner sees:
// membership/leadership per Bot plus where recorded activity actually happened.
function orgSpacesOf(telemetry = {}) {
  const view = telemetry?.organization;
  if (!view || view.status !== 'ready' || !view.organization) return [];
  try {
    const organization = normalizeOrganization(view.organization);
    return Array.isArray(organization.spaces) ? organization.spaces.slice(0, MAX_SPACES) : [];
  } catch (_) {
    return [];
  }
}

function buildSpaceIndex(telemetry = {}, bots = []) {
  const spacesByBot = new Map();
  const knownBots = new Set((Array.isArray(bots) ? bots : [])
    .filter((bot) => bot && typeof bot.id === 'string' && bot.id).map((bot) => bot.id));
  const orgSpaces = orgSpacesOf(telemetry);
  const ensureSpace = (botId, spaceId, name) => {
    let map = spacesByBot.get(botId);
    if (!map) { map = new Map(); spacesByBot.set(botId, map); }
    let entry = map.get(spaceId);
    if (!entry) {
      entry = { spaceId, name: cleanSpaceName(name), replies: 0, invocations: 0, lastActiveAt: 0, role: 'none' };
      map.set(spaceId, entry);
    } else if (!entry.name && name) {
      entry.name = cleanSpaceName(name);
    }
    return entry;
  };
  // Membership and leadership come from the organization read model only.
  for (const space of orgSpaces) {
    if (!space || typeof space.id !== 'string' || !space.id) continue;
    const name = cleanSpaceName(space.name);
    const members = Array.isArray(space.memberBotIds) ? space.memberBotIds : [];
    if (typeof space.leaderBotId === 'string' && knownBots.has(space.leaderBotId)) {
      ensureSpace(space.leaderBotId, space.id, name).role = 'leader';
    }
    for (const memberId of members) {
      if (typeof memberId === 'string' && knownBots.has(memberId)) {
        const entry = ensureSpace(memberId, space.id, name);
        if (entry.role !== 'leader') entry.role = 'member';
      }
    }
  }
  // Recorded invocations carry spaceId when the run was attributed to a space.
  for (const record of Array.isArray(telemetry?.activityRecords) ? telemetry.activityRecords : []) {
    if (!record || typeof record.botId !== 'string' || !knownBots.has(record.botId)) continue;
    if (typeof record.spaceId !== 'string' || !record.spaceId) continue;
    const entry = ensureSpace(record.botId, record.spaceId, '');
    entry.invocations += 1;
    const at = safeTimestamp(record.endedAt || record.startedAt);
    if (at > entry.lastActiveAt) entry.lastActiveAt = at;
  }
  // Group-chat replies keep the classic rooms; they never override organization
  // membership, they only add a named space when the room is not one of them.
  const roomIds = new Set(orgSpaces.map((space) => space.id));
  const conversationToSpace = new Map(orgSpaces
    .filter((space) => typeof space.groupConversationId === 'string' && space.groupConversationId)
    .map((space) => [space.groupConversationId, space]));
  for (const room of [...(Array.isArray(telemetry?.groups) ? telemetry.groups : []),
    ...(Array.isArray(telemetry?.meetings) ? telemetry.meetings : [])]) {
    if (!room || typeof room.id !== 'string' || !room.id) continue;
      const mappedSpace = conversationToSpace.get(room.id) || (roomIds.has(room.id)
        ? orgSpaces.find((space) => space.id === room.id) : null);
      const isOrgSpace = Boolean(mappedSpace);
      // Unnamed rooms that are not organization spaces would only add
      // "room:<uuid>" noise; real spaces always carry a name.
      if (!isOrgSpace && !cleanSpaceName(room.name)) continue;
    for (const msg of Array.isArray(room.messages) ? room.messages : []) {
      if (!msg || (msg.role !== 'bot' && msg.role !== 'assistant')) continue;
      const speakerId = typeof msg.botId === 'string' && msg.botId ? msg.botId
        : (typeof msg.speakerBotId === 'string' && msg.speakerBotId ? msg.speakerBotId : '');
      if (!speakerId || !knownBots.has(speakerId)) continue;
      const entry = mappedSpace ? ensureSpace(speakerId, mappedSpace.id, mappedSpace.name || room.name)
        : ensureSpace(speakerId, 'room:' + room.id, room.name || '');
      if (!isOrgSpace && entry.role === 'none') entry.role = 'guest';
      entry.replies += 1;
      const at = safeTimestamp(msg.ts || msg.at || msg.createdAt);
      if (at > entry.lastActiveAt) entry.lastActiveAt = at;
    }
  }
  return spacesByBot;
}

function topSpacesOf(spacesByBot, botId) {
  const map = spacesByBot instanceof Map ? spacesByBot.get(botId) : null;
  if (!map || !map.size) return { spaces: [], spaceCount: 0 };
  const all = [...map.values()];
  const ranked = all.slice().sort((a, b) =>
    ((b.invocations + b.replies) - (a.invocations + a.replies))
      || (b.lastActiveAt - a.lastActiveAt)
      || a.spaceId.localeCompare(b.spaceId));
  return {
    spaces: ranked.slice(0, TOP_SPACES).map((space) => ({
      spaceId: space.spaceId,
      name: space.name || space.spaceId,
      replies: space.replies,
      invocations: space.invocations,
      lastActiveAt: space.lastActiveAt || null,
      role: space.role,
    })),
    spaceCount: all.length,
  };
}

// Manually annotated personality, normalized and bounded for display. Garbage
// in the stored record degrades to null instead of showing invented labels.
function displayPersonality(raw) {
  const clean = OpenBotPersonality.normalizePersonality(raw);
  if (!clean) return null;
  return {
    mbti: clean.mbti,
    interactionStyle: clean.interactionStyle,
    note: clean.note,
    updatedAt: clean.updatedAt || null,
  };
}

function safeTimestamp(value) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function extractUsageTokens(rawOrAcc) {
  if (!rawOrAcc || typeof rawOrAcc !== 'object') return null;
  let acc = null;
  try {
    acc = readAccounting(rawOrAcc) || readAccounting(rawOrAcc.accounting) || normalizeUsage(rawOrAcc);
  } catch (_) {
    acc = null;
  }
  if (!acc || !acc.tokens) return null;
  const knownValue = (metric) => (metric && metric.known > 0 && Number.isSafeInteger(metric.value) && metric.value >= 0
    ? metric.value : null);
  const input = knownValue(acc.tokens.input);
  const output = knownValue(acc.tokens.output);
  const total = knownValue(acc.tokens.total);
  const cached = knownValue(acc.cache?.hit);
  if (input === null && output === null && total === null) return null;
  const effectiveTotal = total !== null ? total : (input || 0) + (output || 0);
  return {
    input: input || 0,
    output: output || 0,
    total: Number.isSafeInteger(effectiveTotal) ? effectiveTotal : 0,
    cached: cached || 0,
  };
}

function buildUsageIndex(telemetry = {}, bots = []) {
  const activityRecords = Array.isArray(telemetry?.activityRecords) ? telemetry.activityRecords : [];
  const toolRuns = Array.isArray(telemetry?.toolRuns) ? telemetry.toolRuns : [];
  const groups = Array.isArray(telemetry?.groups) ? telemetry.groups : [];
  const meetings = Array.isArray(telemetry?.meetings) ? telemetry.meetings : [];
  const tasks = Array.isArray(telemetry?.tasks) ? telemetry.tasks : [];
  const callStats = telemetry?.callStats && typeof telemetry.callStats === 'object' ? telemetry.callStats : null;

  const botNameMap = new Map();
  const botProfileMap = new Map();
  for (const bot of Array.isArray(bots) ? bots : []) {
    if (bot && typeof bot.id === 'string' && bot.id) {
      botNameMap.set(bot.id, String(bot.name || bot.id));
      botProfileMap.set(bot.id, {
        avatar: typeof bot.avatar === 'string' ? bot.avatar.slice(0, 80) : '',
        color: /^#[0-9a-f]{6}$/i.test(String(bot.color || '')) ? String(bot.color) : '#5b8cff',
      });
    }
  }

  const activityByBot = new Map();
  const activityById = new Map();
  const hostSet = new Set();
  const sourceSet = new Set(ACTIVITY_SOURCES);
  for (const record of activityRecords) {
    if (!record || typeof record !== 'object' || typeof record.botId !== 'string') continue;
    if (typeof record.id === 'string' && record.id) activityById.set(record.id, record);
    if (typeof record.hostId === 'string' && record.hostId) hostSet.add(record.hostId);
    if (typeof record.source === 'string' && record.source) sourceSet.add(record.source);
    let list = activityByBot.get(record.botId);
    if (!list) { list = []; activityByBot.set(record.botId, list); }
    list.push(record);
  }

  const toolRunsByBot = new Map();
  for (const run of toolRuns) {
    if (!run || typeof run !== 'object' || typeof run.botId !== 'string') continue;
    let list = toolRunsByBot.get(run.botId);
    if (!list) { list = []; toolRunsByBot.set(run.botId, list); }
    list.push(run);
  }

  const groupRepliesByBot = new Map();
  const pushGroupReply = (speakerId, msg) => {
    if (!speakerId) return;
    let list = groupRepliesByBot.get(speakerId);
    if (!list) { list = []; groupRepliesByBot.set(speakerId, list); }
    list.push(msg);
  };
  for (const group of groups) {
    if (!group || !Array.isArray(group.messages)) continue;
    for (const msg of group.messages) {
      if (!msg || (msg.role !== 'bot' && msg.role !== 'assistant')) continue;
      const speakerId = typeof msg.botId === 'string' && msg.botId ? msg.botId
        : (typeof msg.speakerBotId === 'string' && msg.speakerBotId ? msg.speakerBotId : '');
      pushGroupReply(speakerId, msg);
    }
  }
  for (const meeting of meetings) {
    if (!meeting || !Array.isArray(meeting.messages)) continue;
    for (const msg of meeting.messages) {
      if (!msg || msg.role === 'user') continue;
      const speakerId = typeof msg.speakerBotId === 'string' && msg.speakerBotId ? msg.speakerBotId
        : (typeof msg.botId === 'string' && msg.botId ? msg.botId : '');
      pushGroupReply(speakerId, msg);
    }
  }

  // Bot-to-Bot interaction & chat partner index (deduplicated delegations + multi-Bot rooms)
  const partnersByBot = new Map();
  const ensurePeer = (fromId, peerId) => {
    let map = partnersByBot.get(fromId);
    if (!map) { map = new Map(); partnersByBot.set(fromId, map); }
    let entry = map.get(peerId);
    if (!entry) {
      entry = { botId: peerId, delegations: 0, chatRooms: 0, chatTurns: 0 };
      map.set(peerId, entry);
    }
    return entry;
  };
  const seenDelegations = new Set();
  const addDelegation = (taskId, fromId, toId) => {
    if (typeof fromId !== 'string' || typeof toId !== 'string' || !fromId || !toId || fromId === toId) return;
    if (botNameMap.size > 0 && (!botNameMap.has(fromId) || !botNameMap.has(toId))) return;
    const key = `${taskId || ''}\0${fromId}\0${toId}`;
    if (taskId && seenDelegations.has(key)) return;
    if (taskId) seenDelegations.add(key);
    ensurePeer(fromId, toId).delegations += 1;
    ensurePeer(toId, fromId).delegations += 1;
  };
  for (const record of activityRecords) {
    if (record && record.kind === 'invocation' && record.taskId && record.delegatorBotId && record.botId) {
      addDelegation(record.taskId, record.delegatorBotId, record.botId);
    }
  }
  for (const task of tasks) {
    if (task && task.id && (task.dispatchSource === 'bot' || task.delegatorBotId) && task.delegatorBotId && task.botId) {
      addDelegation(task.id, task.delegatorBotId, task.botId);
    }
  }
  for (const room of [...meetings, ...groups]) {
    if (!room || typeof room !== 'object') continue;
    const rawIds = Array.isArray(room.participantBotIds) ? room.participantBotIds
      : (Array.isArray(room.botIds) ? room.botIds : []);
    const participantSet = new Set();
    for (const id of rawIds) {
      if (typeof id === 'string' && id && (botNameMap.size === 0 || botNameMap.has(id))) participantSet.add(id);
    }
    const turnCounts = new Map();
    for (const msg of Array.isArray(room.messages) ? room.messages : []) {
      if (!msg || msg.role === 'user') continue;
      const speakerId = typeof msg.speakerBotId === 'string' && msg.speakerBotId ? msg.speakerBotId
        : (typeof msg.botId === 'string' && msg.botId ? msg.botId : '');
      if (!speakerId || (botNameMap.size > 0 && !botNameMap.has(speakerId))) continue;
      participantSet.add(speakerId);
      turnCounts.set(speakerId, (turnCounts.get(speakerId) || 0) + 1);
    }
    const participants = [...participantSet];
    if (participants.length < 2) continue;
    for (let i = 0; i < participants.length; i += 1) {
      for (let j = i + 1; j < participants.length; j += 1) {
        const a = participants[i];
        const b = participants[j];
        const turns = (turnCounts.get(a) || 0) + (turnCounts.get(b) || 0);
        const pa = ensurePeer(a, b);
        const pb = ensurePeer(b, a);
        pa.chatRooms += 1;
        pb.chatRooms += 1;
        pa.chatTurns += turns;
        pb.chatTurns += turns;
      }
    }
  }

  const hostIds = [...hostSet];
  const sources = [...sourceSet];
  const spacesByBot = buildSpaceIndex(telemetry, bots);
  function findActivityForRun(runId) {
    if (typeof runId !== 'string' || !runId) return null;
    if (activityById.has(runId)) return activityById.get(runId);
    for (const hostId of hostIds) {
      for (const source of sources) {
        const candidateId = activityId(hostId, source, runId);
        if (candidateId && activityById.has(candidateId)) return activityById.get(candidateId);
      }
    }
    return null;
  }

  return {
    activityByBot,
    toolRunsByBot,
    groupRepliesByBot,
    partnersByBot,
    spacesByBot,
    botNameMap,
    botProfileMap,
    callBots: callStats && callStats.status === 'recorded' && callStats.bots && typeof callStats.bots === 'object'
      ? callStats.bots : null,
    findActivityForRun,
  };
}

function summarizeBotUsage(bot, usageIndex) {
  const index = usageIndex && typeof usageIndex.findActivityForRun === 'function'
    ? usageIndex : buildUsageIndex(usageIndex);
  const botId = bot && typeof bot.id === 'string' ? bot.id : '';
  let botReplies = 0;
  let userMessages = 0;
  let invocations = 0;
  let meteredRuns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let lastActiveAt = 0;

  const countedRuns = new Set();
  const meteredKeys = new Set();
  const addTokens = (tokens, dedupeKey) => {
    if (!tokens) return;
    if (dedupeKey && meteredKeys.has(dedupeKey)) return;
    if (dedupeKey) meteredKeys.add(dedupeKey);
    meteredRuns += 1;
    inputTokens += tokens.input;
    outputTokens += tokens.output;
    totalTokens += tokens.total;
    cachedTokens += tokens.cached;
  };
  const bumpTime = (ts) => {
    const clean = safeTimestamp(ts);
    if (clean > lastActiveAt) lastActiveAt = clean;
  };

  for (const record of index.activityByBot.get(botId) || []) {
    const recKey = typeof record.id === 'string' && record.id ? record.id : '';
    if (recKey && countedRuns.has(recKey)) continue;
    if (recKey) countedRuns.add(recKey);
    invocations += 1;
    bumpTime(record.endedAt || record.startedAt);
    addTokens(extractUsageTokens(record.accounting || record.usage), recKey || null);
  }

  for (const run of index.toolRunsByBot.get(botId) || []) {
    const runId = typeof run.id === 'string' && run.id ? run.id : '';
    const matchedAct = runId ? index.findActivityForRun(runId) : null;
    if (runId) {
      if (!matchedAct && !countedRuns.has(runId)) invocations += 1;
      countedRuns.add(runId);
    } else {
      invocations += 1;
    }
    bumpTime(run.endedAt || run.startedAt);
    const dedupeKey = matchedAct?.id || runId || null;
    addTokens(extractUsageTokens(run.accounting || run.usage), dedupeKey);
  }

  const messages = Array.isArray(bot?.messages) ? bot.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    bumpTime(msg.ts || msg.at || msg.createdAt);
    if (msg.role === 'bot' || msg.role === 'assistant') {
      botReplies += 1;
      const runId = typeof msg.runId === 'string' && msg.runId ? msg.runId : '';
      if (runId) {
        const matchedAct = index.findActivityForRun(runId);
        if (!matchedAct && !countedRuns.has(runId)) {
          invocations += 1;
          countedRuns.add(runId);
        }
        if (msg.usage) addTokens(extractUsageTokens(msg.usage), matchedAct?.id || runId);
      } else if (msg.usage) {
        const msgKey = typeof msg.id === 'string' && msg.id ? 'msg:' + msg.id : null;
        addTokens(extractUsageTokens(msg.usage), msgKey);
      }
    } else if (msg.role === 'user') {
      userMessages += 1;
    }
  }

  for (const groupMsg of index.groupRepliesByBot.get(botId) || []) {
    botReplies += 1;
    bumpTime(groupMsg.ts || groupMsg.at || groupMsg.createdAt);
    if (groupMsg.usage) {
      const runId = typeof groupMsg.runId === 'string' && groupMsg.runId ? groupMsg.runId : '';
      const matchedAct = runId ? index.findActivityForRun(runId) : null;
      const key = matchedAct?.id || runId || (typeof groupMsg.id === 'string' && groupMsg.id ? 'gmsg:' + groupMsg.id : null);
      addTokens(extractUsageTokens(groupMsg.usage), key);
    }
  }

  const callTotal = index.callBots?.[botId]?.total;
  if (Number.isSafeInteger(callTotal) && callTotal > invocations) invocations = callTotal;

  const peerMap = index.partnersByBot ? index.partnersByBot.get(botId) : null;
  const peers = peerMap ? [...peerMap.values()].map((peer) => {
    const profile = index.botProfileMap && index.botProfileMap.get(peer.botId);
    return {
      botId: peer.botId,
      name: (index.botNameMap && index.botNameMap.get(peer.botId)) || peer.botId,
      avatar: profile ? profile.avatar : '',
      color: profile ? profile.color : '#5b8cff',
      delegations: peer.delegations,
      chatRooms: peer.chatRooms,
      chatTurns: peer.chatTurns,
      interactions: peer.delegations + (peer.chatTurns > 0 ? peer.chatTurns : peer.chatRooms),
    };
  }).sort((a, b) => (b.interactions - a.interactions)
    || ((b.delegations + b.chatTurns) - (a.delegations + a.chatTurns))
    || a.botId.localeCompare(b.botId)) : [];
  const botInteractions = peers.reduce((sum, item) => sum + item.interactions, 0);
  const spaceView = topSpacesOf(index.spacesByBot, botId);

  return {
    botReplies,
    userMessages,
    totalMessages: botReplies + userMessages,
    invocations,
    meteredRuns,
    inputTokens,
    outputTokens,
    totalTokens,
    cachedTokens,
    partnerCount: peers.length,
    botInteractions,
    topPartner: peers.length ? peers[0] : null,
    spaces: spaceView.spaces,
    spaceCount: spaceView.spaceCount,
    lastActiveAt: lastActiveAt || null,
  };
}

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 200;
const REST_MS = 60 * 1000;
const MODEL_WEIGHTS = { config: 20, hello: 45, tools: 35 };
const LAYER_CHECKS = Object.freeze({
  bot: Object.freeze(['binding']),
  harness: Object.freeze(['wiring']),
  model: Object.freeze(['config', 'hello', 'tools']),
});
const CHECK_IDS = Object.freeze(['binding', 'config', 'hello', 'tools', 'wiring']);
const LAYER_IDS = Object.freeze(['bot', 'harness', 'model']);
const HEALTHY = 100;

function scrub(value, apiKey) {
  let text = typeof value === 'string' ? value : '';
  const key = String(apiKey || '');
  if (key) {
    for (const secret of new Set([key, encodeURIComponent(key)])) text = text.split(secret).join('[已隐藏]');
  }
  text = text.replace(/Bearer\s+[^\s"'<>,;]+/gi, 'Bearer [已隐藏]')
    .replace(/Basic\s+[^\s"'<>,;]+/gi, 'Basic [已隐藏]')
    .replace(/\b(?:sk|xai)-[A-Za-z0-9_-]{8,}/g, '[已隐藏]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g, '[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|credential)\s*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (source) => {
      try { const url = new URL(source); return url.origin + url.pathname; }
      catch (_) { return '[网址已隐藏]'; }
    });
  text = redactSecrets(text, { replacement: '[已隐藏]', includeXai: true, includeQueryParams: true }).text;
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 300);
}

function retryDelayMs(error, now) {
  const values = [];
  if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) values.push(error.retryAfterMs);
  if (Number.isFinite(Number(error?.retryAfter)) && error?.retryAfter !== undefined && error.retryAfter !== '')
    values.push(Number(error.retryAfter) * 1000);
  const headers = error?.headers;
  const header = typeof headers?.get === 'function' ? headers.get('retry-after')
    : Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
  if (header !== undefined && header !== null && String(header).trim()) {
    const seconds = Number(header);
    values.push(Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(header)) - now);
  }
  return Math.max(0, ...values.filter((value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - now));
}

const QUOTA_DETAIL_CODES = new Set([
  'quota_exceeded',
  'quota_429',
  'insufficient_quota',
  'billing_not_active',
  'usage_limit_exceeded',
]);
const QUOTA_REASON_RE = /quota|insufficient_quota|usage[_\s-]?limit|rate[_\s-]?limit|billing|余额不足|额度不足|额度已耗尽|订阅过期|欠费/i;

function isQuotaOrSubscriptionFailure(row) {
  if (!row || row.status !== 'fail') return false;
  if (row.httpStatus === 429 || row.httpStatus === 402) return true;
  if (QUOTA_DETAIL_CODES.has(row.detailCode)) return true;
  return QUOTA_REASON_RE.test(String(row.reason || ''));
}

function errorCode(error, apiKey, now = Date.now()) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status || error?.httpStatus || 0);
  const retryAfterMs = retryDelayMs(error, now);
  const meta = status >= 100 && status <= 599 ? { httpStatus: status, ...(retryAfterMs ? { retryAfterMs } : {}) } : {};
  const known = {
    NO_KEY: 'no_key',
    LOGIN_REQUIRED: 'login_required',
    API_ERROR: 'api_error',
    NETWORK: 'network',
    TIMEOUT: 'timeout',
    INVALID_RESPONSE: 'invalid_response',
    STREAM_INCOMPLETE: 'truncated', MODEL_OUTPUT_LIMIT: 'truncated',
    RESPONSE_TOO_LARGE: 'response_too_large',
    INVALID_URL: 'invalid_url',
    ABORTED: 'aborted',
    AGUI_ENTRY_UNSUPPORTED: 'external_unsupported',
    HEALTH_BUDGET_EXHAUSTED: 'probe_budget_exhausted',
    HEALTH_PROBE_FENCED: 'probe_stopped',
    HEALTH_PERSIST_FAILED: 'probe_persist_failed',
  };
  if (known[code]) {
    const rawMsg = String(error?.message || '');
    if (known[code] === 'api_error' && QUOTA_REASON_RE.test(rawMsg)) {
      return { detailCode: known[code], ...meta, reason: scrub(rawMsg, apiKey) };
    }
    return { detailCode: known[code], ...meta };
  }
  return { detailCode: /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code.toLowerCase() : 'check_failed', ...meta, reason: scrub(error?.message || '', apiKey) };
}

function identityOf(identity = {}) {
  const digest = crypto.createHash('sha256');
  digest.update(JSON.stringify([
    String(identity.providerId || '').trim(),
    String(identity.baseUrl || '').trim(),
    String(identity.model || '').trim(),
    String(identity.apiKey || ''),
  ]));
  return digest.digest('hex');
}

function weightOf(id) {
  if (id === 'binding' || id === 'wiring') return 100;
  return MODEL_WEIGHTS[id] || 0;
}

function layerOf(id, checks, { toolsEnabled = false } = {}) {
  const wanted = LAYER_CHECKS[id] || [];
  const rows = wanted.map((checkId) => (checks || []).find((row) => row && row.id === checkId)).filter(Boolean);
  const requiredIds = id === 'model'
    ? ['config', 'hello', ...(toolsEnabled ? ['tools'] : [])]
    : wanted.slice();
  const required = rows.filter((row) => requiredIds.includes(row.id));
  const failures = rows.filter((row) => row.status === 'fail');
  const requiredFailures = failures.filter((row) => requiredIds.includes(row.id));
  const hardRequiredFailures = requiredFailures.filter((row) => !isQuotaOrSubscriptionFailure(row));
  const quotaRequiredFailures = requiredFailures.filter((row) => isQuotaOrSubscriptionFailure(row));
  const requiredUnknown = required.some((row) => !['pass', 'fail'].includes(row.status));
  const scored = rows.filter((row) => row.status === 'pass' || row.status === 'fail');
  const total = scored.reduce((sum, row) => sum + weightOf(row.id), 0);
  const earned = scored.filter((row) => row.status === 'pass').reduce((sum, row) => sum + weightOf(row.id), 0);
  let status;
  if (hardRequiredFailures.length) status = 'unhealthy';
  else if (quotaRequiredFailures.length || failures.length) status = 'degraded';
  else if (!rows.length || rows.every((row) => row.status === 'skip')) status = 'unchecked';
  else if (requiredUnknown) status = 'unverified';
  else if (required.length && required.every((row) => row.status === 'pass')) status = 'healthy';
  else status = 'unchecked';
  let score = total ? Math.round((earned / total) * 100) : null;
  if (score !== null && status === 'unhealthy') score = Math.min(score, 59);
  if (!required.length || (requiredUnknown && !requiredFailures.length)) score = null;
  const detailCode = failures[0]?.detailCode || rows.find((row) => row.status === 'unverified')?.detailCode ||
    rows.find((row) => row.status === 'pass')?.detailCode || 'not_checked';
  return { id, status, score, detailCode, checks: wanted.slice() };
}

function layersOf(checks, options = {}) {
  return Object.fromEntries(LAYER_IDS.map((id) => [id, layerOf(id, checks, options)]));
}

function overallOf(layers) {
  const states = LAYER_IDS.map((id) => layers?.[id]?.status).filter((state) => state && state !== 'not_applicable');
  if (states.includes('unhealthy')) return 'unhealthy';
  if (states.includes('degraded')) return 'degraded';
  if (states.includes('unverified')) return 'unverified';
  if (states.includes('unchecked')) return 'unchecked';
  return states.length ? 'healthy' : 'unchecked';
}

function bottleneckOf(layers) {
  const rank = { unhealthy: 0, degraded: 1, unverified: 2, unchecked: 3, healthy: 4, not_applicable: 5 };
  return LAYER_IDS
    .filter((id) => layers?.[id] && layers[id].status !== 'not_applicable')
    .sort((a, b) => (rank[layers[a].status] ?? 9) - (rank[layers[b].status] ?? 9))[0] || null;
}

function scoreOf(checks, options = {}) {
  const layers = layersOf(checks, options);
  const scores = LAYER_IDS.map((id) => layers[id].score).filter((score) => Number.isFinite(score));
  const allScored = LAYER_IDS.every((id) => Number.isFinite(layers[id].score));
  return {
    score: allScored ? Math.min(...scores) : null,
    status: overallOf(layers),
    bottleneck: bottleneckOf(layers),
    layers,
  };
}

// Magpie rests a provider for a minute after a quota/rate refusal or an
// upstream failure instead of spending every later request on a doomed try.
// The health center retains provider retry times for every check.
function restUntilOf(checks, now) {
  const waits = (checks || []).filter((row) => row?.status === 'fail' &&
    (row.httpStatus === 429 || row.httpStatus >= 500)).map((row) => Math.max(REST_MS, row.retryAfterMs || 0));
  return waits.length ? now + Math.max(...waits) : 0;
}

function check(id, status, detailCode, extra = {}) {
  return { id, status, detailCode, ...extra };
}

function bindingCheck(binding) {
  if (!binding) return check('binding', 'unverified', 'binding_unverified');
  if (binding.ok === true) {
    return check('binding', 'pass', 'binding_ok', {
      executorId: binding.executorId,
      transport: binding.transport,
    });
  }
  return check('binding', 'fail', binding.detailCode || 'binding_invalid', {
    executorId: binding.executorId,
    transport: binding.transport,
    reason: scrub(binding.reason, ''),
  });
}

function wiringCheck(wiring) {
  if (!wiring) return check('wiring', 'unverified', 'wiring_unverified');
  if (wiring.ok === true) {
    return check('wiring', 'pass', 'wiring_ok', {
      harness: wiring.harness,
      evidence: wiring.evidence || 'static',
    });
  }
  return check('wiring', wiring.status === 'unverified' ? 'unverified' : 'fail',
    wiring.detailCode || 'wiring_missing', {
      harness: wiring.harness,
      evidence: wiring.evidence || 'static',
      reason: scrub(wiring.reason, ''),
    });
}

function modelChecks(bot, api) {
  const model = String(bot?.model || '').trim() || String(api?.model || '').trim();
  const providerId = String(bot?.providerId || '');
  const hasKey = Boolean(api?.apiKey);
  const detailCode = !hasKey ? 'no_key' : !model ? 'no_model' : !api?.baseUrl ? 'no_base_url' : 'config_ok';
  return [
    check('config', detailCode === 'config_ok' ? 'pass' : 'fail', detailCode,
    { model, providerId }),
    check('hello', 'unverified', 'not_checked'),
    check('tools', 'unverified', 'not_checked'),
  ];
}

async function probeHello(chat, { apiKey, signal, healthProbe, now = Date.now }) {
  const started = Date.now();
  try {
    const result = await chat({ messages: [{ role: 'user', content: '你好' }], maxTokens: 200, signal, healthProbe: { ...healthProbe, kind: 'hello' } });
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    const elapsed = Date.now() - started;
    if (!text) return check('hello', 'fail', 'reply_empty', { ms: elapsed });
    return check('hello', 'pass', 'reply_ok', {
      ms: elapsed,
      sample: scrub(text.slice(0, 40), apiKey),
    });
  } catch (error) {
    const info = errorCode(error, apiKey, now());
    return check('hello', String(error?.code || '').startsWith('HEALTH_') ? 'unverified' : 'fail', info.detailCode, { ms: Date.now() - started, ...info });
  }
}

const PING_TOOL = Object.freeze({
  type: 'function',
  function: {
    name: 'health_ping',
    description: 'Health check ping. Call this tool with ok=true.',
    parameters: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    },
  },
});

async function probeTools(chat, { apiKey, signal, healthProbe, now = Date.now }) {
  const started = Date.now();
  try {
    const result = await chat({
      messages: [{ role: 'user', content: '请调用 health_ping 工具，参数 ok=true。只发起工具调用即可。' }],
      tools: [PING_TOOL],
      maxTokens: 200,
      signal,
      healthProbe: { ...healthProbe, kind: 'tools' },
    });
    const elapsed = Date.now() - started;
    const calls = Array.isArray(result?.tool_calls) ? result.tool_calls : [];
    const names = calls.map((call) => call?.function?.name).filter((name) => typeof name === 'string');
    if (names.includes('health_ping')) return check('tools', 'pass', 'tool_ok', { ms: elapsed, tool: 'health_ping' });
    return check('tools', 'fail', names.length ? 'tool_other' : 'tool_missing', {
      ms: elapsed,
      tool: names.slice(0, 3).join(',') || undefined,
    });
  } catch (error) {
    const info = errorCode(error, apiKey, now());
    return check('tools', String(error?.code || '').startsWith('HEALTH_') ? 'unverified' : 'fail', info.detailCode, { ms: Date.now() - started, ...info });
  }
}

class BotHealthCenter {
  constructor(dir, options = {}) {
    this.file = path.join(dir, 'bot-health-center.json');
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TTL_MS;
    this.inflight = new Map();
    this.batches = new Map();
    const loaded = readJson(this.file, { version: 1, receipts: {} }, (data) =>
      Boolean(data) && data.version === 1 && data.receipts && typeof data.receipts === 'object' && !Array.isArray(data.receipts));
    this.warning = loaded.warning || '';
    this.receipts = new Map();
    for (const [key, receipt] of Object.entries(loaded.value.receipts || {})) {
      const clean = this.cleanReceipt(receipt);
      if (/^[a-f0-9]{64}$/.test(key) && clean) this.receipts.set(key, { ...clean, identityKey: key });
    }
  }

  cleanReceipt(receipt) {
    if (!receipt || !Array.isArray(receipt.checks) || !Number.isFinite(receipt.checkedAt)) return null;
    const checks = receipt.checks
      .filter((row) => row && LAYER_CHECKS.model.includes(row.id) && ['pass', 'fail', 'skip', 'unverified'].includes(row.status))
      .map((row) => {
        const clean = { id: row.id, status: row.status, detailCode: typeof row.detailCode === 'string' ? row.detailCode.slice(0, 40) : 'unknown' };
        for (const key of ['model', 'providerId', 'harness', 'tool']) {
          if (typeof row[key] === 'string') clean[key] = row[key].slice(0, 120);
        }
        for (const key of ['ms', 'httpStatus', 'retryAfterMs']) {
          if (Number.isFinite(row[key]) && row[key] >= 0) clean[key] = Math.round(row[key]);
        }
        if (typeof row.reason === 'string' && row.reason) clean.reason = row.reason.slice(0, 300);
        if (typeof row.sample === 'string' && row.sample) clean.sample = row.sample.slice(0, 60);
        return clean;
      });
    const score = scoreOf(checks, { toolsEnabled: receipt.toolsEnabled === true });
    return {
      checks,
      score: score.layers.model.score,
      status: score.layers.model.status,
      bottleneck: 'model',
      layers: score.layers,
      checkedAt: receipt.checkedAt,
      expiresAt: Number.isFinite(receipt.expiresAt) ? receipt.expiresAt : receipt.checkedAt + this.ttlMs,
      restUntil: Number.isFinite(receipt.restUntil) && receipt.restUntil > receipt.checkedAt ? receipt.restUntil : 0,
      model: typeof receipt.model === 'string' ? receipt.model.slice(0, 120) : '',
      providerId: typeof receipt.providerId === 'string' ? receipt.providerId.slice(0, 120) : '',
      sample: typeof receipt.sample === 'string' ? receipt.sample.slice(0, 60) : '',
      toolsEnabled: receipt.toolsEnabled === true,
    };
  }

  inspect(identity) {
    const key = identityOf(identity);
    const receipt = this.receipts.get(key);
    if (!receipt) {
      return {
        identityKey: key,
        status: 'unchecked',
        overall: 'unchecked',
        score: null,
        checks: [],
        layers: layersOf([]),
        bottleneck: null,
        checkedAt: null,
        expiresAt: null,
      };
    }
    const stale = this.now() >= receipt.expiresAt || this.now() < receipt.checkedAt;
    if (stale) return { ...receipt, identityKey: key, status: 'stale', overall: receipt.status, stale: true, cooling: false };
    if (this.inflight.has(key)) return { ...receipt, identityKey: key, status: 'checking' };
    return { ...receipt, identityKey: key, cooling: this.now() < receipt.restUntil };
  }

  rows(bots, describe, telemetry = {}) {
    const counts = new Map();
    const usageIndex = buildUsageIndex(telemetry, bots);
    const rows = [];
    for (const bot of Array.isArray(bots) ? bots : []) {
      if (!bot || typeof bot.id !== 'string') continue;
      let info = null;
      try { info = describe(bot); } catch (_) { info = null; }
      if (!info || typeof info !== 'object') {
        info = { identity: null, external: true, status: 'unverified', detailCode: 'describe_failed' };
      }
      const external = !info.identity;
      const binding = bindingCheck(info.binding);
      const wiring = wiringCheck(info.wiring);
      let health;
      if (external) {
        const detailCode = info.detailCode || 'not_checked';
        const model = info.status === 'unhealthy'
          ? check('config', 'fail', detailCode)
          : check('config', 'unverified', detailCode);
        const checks = [
          binding,
          model,
          check('hello', 'unverified', detailCode),
          check('tools', 'unverified', detailCode),
          wiring,
        ];
        const summary = scoreOf(checks, { toolsEnabled: bot.toolsEnabled === true });
        health = {
          identityKey: '',
          checks,
          ...summary,
          status: summary.status,
          overall: summary.status,
          detailCode: summary.layers?.[summary.bottleneck]?.detailCode || detailCode,
          checkedAt: null,
          expiresAt: null,
        };
      } else {
        const inspected = this.inspect(info.identity);
        const checks = [binding,
          ...(inspected.checks?.length ? inspected.checks.filter((row) => LAYER_CHECKS.model.includes(row.id)) : [
            check('config', 'skip', 'not_checked'), check('hello', 'skip', 'not_checked'), check('tools', 'skip', 'not_checked')]),
          wiring];
        const summary = scoreOf(checks, { toolsEnabled: bot.toolsEnabled === true });
        const status = inspected.status === 'stale' || inspected.status === 'checking'
          ? inspected.status : summary.status;
        health = {
          ...inspected,
          checks,
          layers: summary.layers,
          bottleneck: summary.bottleneck,
          score: summary.score,
          status,
          overall: summary.status,
          detailCode: summary.layers?.[summary.bottleneck]?.detailCode || info.detailCode || 'not_checked',
          stale: Boolean(inspected.stale),
        };
      }
      if (health.identityKey) counts.set(health.identityKey, (counts.get(health.identityKey) || 0) + 1);
      rows.push({
        id: bot.id,
        name: String(bot.name || bot.id),
        avatar: typeof bot.avatar === 'string' ? bot.avatar.slice(0, 80) : '',
        color: /^#[0-9a-f]{6}$/i.test(String(bot.color || '')) ? String(bot.color) : '',
        createdAt: Number.isFinite(bot.createdAt) ? bot.createdAt : 0,
        avatarChoice: bot.avatarChoice === 'manual' ? 'manual' : '',
        providerId: String(info.providerId || bot.providerId || ''),
        model: String(info.model || bot.model || ''),
        harness: String(bot.harness || ''),
        toolsEnabled: bot.toolsEnabled === true,
        external: Boolean(info.external),
        inherited: Boolean(info.inherited),
        identityKey: health.identityKey,
        status: health.status,
        overall: health.overall || health.status,
        stale: Boolean(health.stale),
        score: health.score,
        layers: health.layers,
        bottleneck: health.bottleneck,
        checks: health.checks,
        detailCode: health.detailCode,
        sample: health.sample || '',
        checkedAt: health.checkedAt || null,
        expiresAt: health.expiresAt || null,
        restUntil: health.restUntil || 0,
        cooling: Boolean(health.cooling),
        sharedWith: health.identityKey ? counts.get(health.identityKey) || 1 : 1,
        usage: summarizeBotUsage(bot, usageIndex),
        personality: displayPersonality(bot.personality),
      });
    }
    for (const row of rows) row.sharedWith = row.identityKey ? counts.get(row.identityKey) || 1 : 1;
    return rows;
  }

  endBatch(batchId) { return this.batches.delete(batchId); }

  project(receipt, { binding, wiring, toolsEnabled = false } = {}) {
    const checks = [bindingCheck(binding), ...receipt.checks.filter((row) => LAYER_CHECKS.model.includes(row.id)), wiringCheck(wiring)];
    const summary = scoreOf(checks, { toolsEnabled });
    return { ...receipt, checks, ...summary, detailCode: summary.layers?.[summary.bottleneck]?.detailCode || receipt.detailCode || 'not_checked', toolsEnabled };
  }

  async check(bot, { identity, chat, wiring = null, binding = null, modelFailure = null,
    signal, force = false, batchId = '', requestBoundary = null }) {
    const toolsEnabled = bot?.toolsEnabled === true;
    const projection = { binding, wiring, toolsEnabled };
    if (!identity) {
      return this.project({ identityKey: '', checks: [
        check('config', modelFailure ? 'fail' : 'unverified', modelFailure || 'external_unsupported'),
        check('hello', modelFailure ? 'skip' : 'unverified', modelFailure || 'external_unsupported'),
        check('tools', modelFailure ? 'skip' : 'unverified', modelFailure || 'external_unsupported')],
        checkedAt: this.now(), expiresAt: this.now() + this.ttlMs }, projection);
    }
    const key = identityOf(identity);
    let batch;
    if (batchId) {
      batch = this.batches.get(batchId);
      if (!batch) { batch = new Map(); this.batches.set(batchId, batch); }
      if (batch.has(key)) return this.project({ ...await batch.get(key), shared: true, httpRequests: 0 }, projection);
    }
    if (this.inflight.has(key)) {
      const shared = this.inflight.get(key);
      if (batch) batch.set(key, shared);
      return this.project({ ...await shared, shared: true, httpRequests: 0 }, projection);
    }
    const existing = this.receipts.get(key);
    const authBlocked = existing?.checks.some((row) => row.status === 'fail' && [401, 403].includes(row.httpStatus));
    const cooling = existing && this.now() < existing.restUntil;
    // force expresses a request to check; it is not new authentication evidence
    // or authority to ignore provider retry times. Identity change is the gate
    // for a new authentication check. Cache hits also finish this batch item.
    if (existing && (authBlocked || cooling)) {
      const reused = { ...existing, identityKey: key, cooling: Boolean(cooling), skipped: true,
        retryBlocked: authBlocked ? 'authentication_identity_unchanged' : 'provider_cooling', httpRequests: 0 };
      if (batch) batch.set(key, Promise.resolve(reused));
      return this.project(reused, projection);
    }
    const operation = (async () => {
      const checks = modelChecks({ model: identity.model, providerId: identity.providerId }, identity);
      const config = checks.find((row) => row.id === 'config');
      if (config.status === 'pass') {
        const options = { apiKey: identity.apiKey, signal, now: this.now, healthProbe: { requestBoundary, batchId } };
        if (signal?.aborted) throw Object.assign(new Error('检测已取消'), { code: 'ABORTED' });
        const hello = await probeHello(chat, options);
        checks[1] = hello;
        if (signal?.aborted) throw Object.assign(new Error('检测已取消'), { code: 'ABORTED' });
        // An unsuccessful hello never authorizes a second paid request.
        checks[2] = hello.status === 'pass' ? await probeTools(chat, options)
          : check('tools', 'skip', 'hello_not_passed');
      } else {
        checks[1] = check('hello', 'skip', 'not_checked');
        checks[2] = check('tools', 'skip', 'not_checked');
      }
      const checkedAt = this.now();
      const receipt = this.cleanReceipt({ checks, checkedAt, expiresAt: checkedAt + this.ttlMs,
        restUntil: restUntilOf(checks, checkedAt), model: String(identity.model || ''),
        providerId: String(identity.providerId || ''), sample: checks[1]?.sample || '', toolsEnabled: false });
      const stored = this.save(key, receipt);
      return { ...stored, cooling: this.now() < stored.restUntil,
        ...(requestBoundary ? requestBoundary.summary() : {}) };
    })();
    this.inflight.set(key, operation);
    if (batch) batch.set(key, operation);
    try { return this.project(await operation, projection); }
    finally { if (this.inflight.get(key) === operation) this.inflight.delete(key); }
  }

  save(key, receipt) {
    const next = new Map(this.receipts);
    next.set(key, receipt);
    const recent = [...next].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, MAX_RECEIPTS);
    try {
      writeJson(this.file, { version: 1, receipts: Object.fromEntries(recent) });
      this.receipts = new Map(recent);
    } catch (error) {
      this.warning = '健康检测结果无法保存：' + scrub(error?.message, '');
      this.receipts = next;
    }
    return { ...receipt, identityKey: key };
  }
}

module.exports = {
  BotHealthCenter,
  buildUsageIndex,
  summarizeBotUsage,
  identityOf,
  layersOf,
  overallOf,
  scoreOf,
  isQuotaOrSubscriptionFailure,
  scrub,
  CHECK_IDS,
  LAYER_IDS,
  LAYER_CHECKS,
  MODEL_WEIGHTS,
};
