'use strict';

const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const { redactSecrets } = require('./agent-memory-migration');

const SCHEMA = 'botstudio.transcript-share/1';
const TRANSCRIPT_SHARE_MAX_BYTES = 128 * 1024;
const MAX_MESSAGES = 40;
const RECEIPT_MS = 10 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const LIMITS = [10, 20, MAX_MESSAGES];
const DAYS = [1, 7, 30];
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const roles = ['user', 'bot'];

function fail(code) { throw Object.assign(new Error(code), { code }); }

function fields(value, allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !allowed.includes(key))) fail('TRANSCRIPT_SHARE_INVALID');
}

function visibleShareText(value) {
  return redactSecrets(value).text
    .replace(/<think(?:\s[^>]*)?>[\s\S]*?(?:<\/think\s*>|$)/gi, '')
    .replace(/^\s*(`{3,}|~{3,})\s*(?:a2ui|a2page)\b[^\n]*\n[\s\S]*?(?:\n\s*\1[ \t]*(?=\n|$)|$)/gim, '')
    .replace(/#token=[A-Za-z0-9_-]+/g, '#token=[已隐藏]')
    .replace(/(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)[^\r\n\t"'<>|`，。； )]+/gi, '[本机路径]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
}

function readTranscriptShareDocument(value) {
  fields(value, ['schema', 'botName', 'messages']);
  if (value.schema !== SCHEMA || typeof value.botName !== 'string' || value.botName.length > 160 ||
      !Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > MAX_MESSAGES) {
    fail('TRANSCRIPT_SHARE_INVALID');
  }
  const messages = value.messages.map(message => {
    fields(message, ['role', 'text']);
    if (!roles.includes(message.role) || typeof message.text !== 'string') fail('TRANSCRIPT_SHARE_INVALID');
    if (Buffer.byteLength(message.text) > TRANSCRIPT_SHARE_MAX_BYTES) fail('TRANSCRIPT_SHARE_TOO_LARGE');
    const text = visibleShareText(message.text);
    if (!text) fail('TRANSCRIPT_SHARE_INVALID');
    return { role: message.role, text };
  });
  const result = { schema: SCHEMA, botName: visibleShareText(value.botName).slice(0, 80) || 'Bot', messages };
  if (Buffer.byteLength(JSON.stringify(result)) > TRANSCRIPT_SHARE_MAX_BYTES) fail('TRANSCRIPT_SHARE_TOO_LARGE');
  return result;
}

function summarizeTranscript(value) {
  return { botName: value.botName, messageCount: value.messages.length };
}

function projectBotTranscript(bot, { limit = 20, messageIndex } = {}) {
  if (!LIMITS.includes(limit) || (messageIndex !== undefined && (!Number.isSafeInteger(messageIndex) || messageIndex < 0))) {
    fail('TRANSCRIPT_SHARE_INVALID');
  }
  const source = Array.isArray(bot?.messages) ? bot.messages : [];
  const selected = messageIndex === undefined ? source : source.slice(messageIndex, messageIndex + 1);
  const messages = [];
  for (let i = selected.length - 1; i >= 0 && messages.length < limit; i--) {
    const message = selected[i];
    if (!message || message.error || message.streaming || message.stopped || !roles.includes(message.role)) continue;
    const visible = (message.role === 'user' && message.pageInstruction) || message.text;
    if (typeof visible !== 'string') continue;
    if (Buffer.byteLength(visible) > TRANSCRIPT_SHARE_MAX_BYTES) fail('TRANSCRIPT_SHARE_TOO_LARGE');
    const text = visibleShareText(visible);
    if (text) messages.push({ role: message.role, text });
  }
  if (!messages.length) fail('TRANSCRIPT_SHARE_EMPTY');
  return readTranscriptShareDocument({ schema: SCHEMA, botName: String(bot?.name || 'Bot').slice(0, 160), messages: messages.reverse() });
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function createTranscriptShareDesktop({ getClient, readBot, assertOpen, now = Date.now }) {
  const attempts = randomBytes(32);
  const receipts = new Map();

  function metadata(value, id) {
    if (!matches(UUID, value?.id) || (id && id !== value.id) ||
        !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) || value.createdAt >= value.expiresAt ||
        typeof value.summary?.botName !== 'string' || !Number.isSafeInteger(value.summary?.messageCount) ||
        value.summary.messageCount < 1 || value.summary.messageCount > MAX_MESSAGES) fail('TRANSCRIPT_SHARE_INVALID_RESPONSE');
    return { id: value.id, createdAt: value.createdAt, expiresAt: value.expiresAt,
      summary: { botName: value.summary.botName.slice(0, 80), messageCount: value.summary.messageCount } };
  }

  return async function transcriptShare(action, input = {}) {
    assertOpen();
    if (action === 'preview') {
      fields(input, ['botId', 'limit', 'messageIndex']);
      const transcript = projectBotTranscript(readBot(input.botId), input);
      const timestamp = now();
      for (const [id, item] of receipts) if (item.until <= timestamp) receipts.delete(id);
      if (receipts.size >= 16) receipts.delete(receipts.keys().next().value);
      const receiptId = randomUUID();
      receipts.set(receiptId, { request: { ...input }, digest: digest(transcript), until: timestamp + RECEIPT_MS });
      return { receiptId, transcript, summary: summarizeTranscript(transcript) };
    }

    const client = getClient();
    if (action === 'capability') {
      fields(input, []);
      const result = await client.transcriptShare('capability');
      return { available: result.enabled === true, signedIn: result.signedIn === true };
    }
    if (action === 'create') {
      fields(input, ['receiptId', 'days', 'attemptId']);
      const { receiptId, days, attemptId } = input;
      if (!matches(UUID, receiptId) || !matches(UUID, attemptId) || !DAYS.includes(days)) fail('TRANSCRIPT_SHARE_INVALID');
      const receipt = receipts.get(receiptId);
      if (!receipt || receipt.until <= now()) fail('TRANSCRIPT_SHARE_PREVIEW_STALE');
      const transcript = projectBotTranscript(readBot(receipt.request.botId), receipt.request);
      if (digest(transcript) !== receipt.digest) fail('TRANSCRIPT_SHARE_PREVIEW_STALE');
      const token = createHmac('sha256', attempts).update(attemptId).digest('base64url');
      const result = await client.transcriptShare('create', { id: attemptId, token, days, transcript });
      return { share: metadata(result?.share, attemptId), link: `${client.url}/t/${attemptId}#token=${token}` };
    }
    if (action === 'list') {
      fields(input, []);
      const result = await client.transcriptShare('list');
      if (!Array.isArray(result?.shares)) fail('TRANSCRIPT_SHARE_INVALID_RESPONSE');
      return { shares: result.shares.map(value => metadata(value)) };
    }
    if (action === 'revoke') {
      fields(input, ['id']);
      if (!matches(UUID, input.id)) fail('TRANSCRIPT_SHARE_INVALID');
      if ((await client.transcriptShare('revoke', { id: input.id }))?.ok !== true) fail('TRANSCRIPT_SHARE_INVALID_RESPONSE');
      return {};
    }
    fail('TRANSCRIPT_SHARE_INVALID');
  };
}

module.exports = { SCHEMA, TRANSCRIPT_SHARE_MAX_BYTES, readTranscriptShareDocument, summarizeTranscript, projectBotTranscript, createTranscriptShareDesktop };
