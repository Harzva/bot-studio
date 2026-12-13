'use strict';

// Host-generated primary inbox messages are canonical, bounded execution
// sources. This module performs validation and pure context projection only:
// it never reads storage, launches work, or adds mutable task state.

const MAX_TEXT_BYTES = 16 * 1024;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const INBOX_ID = /^[0-9a-f]{32}$/;
const SOURCE_PREFIX = 'msg_inbox_';

function invalid(message) {
  return Object.assign(new Error(message), { code: 'PRIMARY_INBOX_INVALID' });
}

function required(message) {
  return Object.assign(new Error(message), { code: 'PRIMARY_INBOX_SOURCE_REQUIRED' });
}

function conflict(message) {
  return Object.assign(new Error(message), { code: 'PRIMARY_INBOX_CONFLICT' });
}

function token(value) {
  return typeof value === 'string' && TOKEN.test(value);
}

function inboxId(value) {
  return typeof value === 'string' && INBOX_ID.test(value);
}

function ownKeys(value) {
  return Reflect.ownKeys(value);
}

function assertParsed(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('A parsed primary inbox input is required');
  }
  const keys = ownKeys(value).sort();
  if (keys.length !== 4 || keys.join(',') !== 'botId,id,selectedTaskId,text') {
    throw invalid('Primary inbox input has an unexpected shape');
  }
  if (!token(value.botId) || !inboxId(value.id) || typeof value.text !== 'string') {
    throw invalid('Primary inbox identities and text are invalid');
  }
  if (value.selectedTaskId !== null && !token(value.selectedTaskId)) {
    throw invalid('The selected task identity is invalid');
  }
  if (value.text.trim().length === 0 || Buffer.byteLength(value.text, 'utf8') > MAX_TEXT_BYTES) {
    throw invalid('Primary inbox text must be nonblank and at most 16 KiB');
  }
}

function isPrimaryUser(row) {
  return Boolean(row) && row.role === 'user' && row.kind === 'primary-inbox-user';
}

function canonicalSource(row, parsed, sourceId) {
  if (!row || row.id !== sourceId || !isPrimaryUser(row) || row.text !== parsed.text || !Number.isSafeInteger(row.ts) || row.ts < 1) return false;
  const hasTask = Object.hasOwn(row, 'inboxTaskId');
  if (parsed.selectedTaskId === null) return !hasTask;
  return hasTask && row.inboxTaskId === parsed.selectedTaskId;
}

function sourceIdFor(id) {
  if (!inboxId(id)) throw invalid('A 32-character lowercase inbox id is required');
  return SOURCE_PREFIX + id;
}

function parsePrimaryInboxInput(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      !['botId', 'id', 'text'].every(key => Object.hasOwn(input, key)) ||
      Reflect.ownKeys(input).some(key => !['botId', 'id', 'text', 'selectedTaskId'].includes(key))) {
    throw invalid('消息参数无效');
  }
  if (typeof input.text !== 'string' || Buffer.byteLength(input.text, 'utf8') > MAX_TEXT_BYTES)
    throw invalid('这条消息超过 16 KiB，请缩短后再发送');
  const value = { botId: input.botId, id: input.id, text: input.text.trimEnd(), selectedTaskId: input.selectedTaskId ?? null };
  assertParsed(value);
  return Object.freeze(value);
}

function primaryInboxSourceId(id) {
  return sourceIdFor(id);
}

function primaryInboxRunId(id) {
  if (!inboxId(id)) throw invalid('A 32-character lowercase inbox id is required');
  return 'inbox_' + id;
}

function createPrimaryInboxMessage(parsed, ts) {
  assertParsed(parsed);
  if (!Number.isSafeInteger(ts) || ts < 1) throw invalid('Invalid inbox timestamp');
  const base = {
    id: primaryInboxSourceId(parsed.id),
    role: 'user',
    kind: 'primary-inbox-user',
    text: parsed.text,
    ts,
  };
  return Object.freeze(parsed.selectedTaskId === null ? base : Object.freeze({
    ...base,
    inboxTaskId: parsed.selectedTaskId,
  }));
}

function findPrimaryInboxMessage(bot, parsed) {
  assertParsed(parsed);
  const rows = bot && Array.isArray(bot.messages) ? bot.messages : [];
  const sourceId = primaryInboxSourceId(parsed.id);
  let exact = null;
  let exactCount = 0;
  let collision = false;
  for (const row of rows) {
    if (!row || row.id !== sourceId) continue;
    if (canonicalSource(row, parsed, sourceId)) {
      exact = row;
      exactCount += 1;
    } else {
      collision = true;
    }
  }
  if (collision || exactCount > 1) throw conflict('Primary inbox source content is ambiguous');
  return exactCount === 1 ? exact : undefined;
}

function primaryInboxContext(bot, sourceId) {
  const raw = Array.isArray(bot?.messages) ? bot.messages : [];
  const index = raw.findIndex(row => row?.id === sourceId);
  const source = raw[index];
  const start = bot?.agent?.id && Number.isInteger(bot.agentSessionResetIndex)
    ? Math.max(0, bot.agentSessionResetIndex) : 0;
  if (typeof sourceId !== 'string' || !sourceId.startsWith(SOURCE_PREFIX) ||
      !inboxId(sourceId.slice(SOURCE_PREFIX.length)) || index < start || !isPrimaryUser(source) ||
      source.inboxTaskId || raw.some((row, pos) => pos !== index && row?.id === sourceId))
    throw required('找不到本次收件的原始消息');

  const predecessors = raw.slice(start, index);
  const runIds = new Set(predecessors.filter(row => isPrimaryUser(row) && !row.inboxTaskId &&
    typeof row.id === 'string' && row.id.startsWith(SOURCE_PREFIX) && inboxId(row.id.slice(SOURCE_PREFIX.length)))
    .map(row => primaryInboxRunId(row.id.slice(SOURCE_PREFIX.length))));
  const lateReplies = new Map();
  for (const row of raw.slice(index + 1)) {
    if (row?.role === 'bot' && runIds.has(row.runId) && ['executor-result', 'tool-run'].includes(row.kind) && !lateReplies.has(row.runId))
      lateReplies.set(row.runId, row);
  }
  const visible = predecessors.filter(row => row && !(isPrimaryUser(row) && row.inboxTaskId));
  const onTime = new Set(visible.filter(row => row.role === 'bot').map(row => row.runId));
  const messages = visible.flatMap(row => {
    if (!isPrimaryUser(row) || typeof row.id !== 'string' || !row.id.startsWith(SOURCE_PREFIX)) return [row];
    const id = 'inbox_' + row.id.slice(SOURCE_PREFIX.length);
    const reply = !onTime.has(id) && lateReplies.get(id);
    return reply ? [row, reply] : [row];
  });
  return { ...bot, messages: [...messages, source], summary: null, agentSessionResetIndex: 0 };
}

module.exports = {
  parsePrimaryInboxInput,
  primaryInboxSourceId,
  primaryInboxRunId,
  createPrimaryInboxMessage,
  findPrimaryInboxMessage,
  primaryInboxContext,
};
