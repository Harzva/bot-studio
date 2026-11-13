'use strict';

// Feishu customer pilot: one host-configured conversation, durable local
// state, and an injected transport. The renderer never supplies chat or
// connection identity; every command receives the host-trusted scope and
// configuration. Drafting is read-only. Sending is explicit, revision-checked
// and attempted at most once per draft.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ACTIONS = new Set(['list', 'detail', 'sync', 'draft', 'send', 'takeover']);
const ACTORS = new Set(['customer', 'human', 'bot', 'system']);
const MODES = new Set(['live', 'preview']);
const THREAD_LABEL = '飞书客户会话';
const MAX_ID = 200;
const MAX_TEXT = 100_000;
const MAX_AUTHOR = 200;
const MAX_MESSAGES = 5_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(space_id, bot_id, connection_id, chat_id)
  );
  CREATE INDEX IF NOT EXISTS threads_scope ON threads(space_id, bot_id, connection_id, chat_id);
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    external_id TEXT,
    direction TEXT NOT NULL,
    actor TEXT NOT NULL,
    text TEXT NOT NULL,
    state TEXT NOT NULL,
    at INTEGER NOT NULL,
    author TEXT,
    draft_id TEXT,
    operation_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS messages_external ON messages(thread_id, external_id) WHERE external_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, at, seq);
  CREATE TABLE IF NOT EXISTS drafts (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

function fail(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) Object.assign(error, details);
  throw error;
}

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactObject(value, allowed, name, code = 'INVALID_ARGUMENT') {
  if (!plainObject(value)) fail(code, `Invalid ${name}.`);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== allowed.length || keys.some(key => typeof key !== 'string' || !allowed.includes(key))) {
    fail(code, `Invalid ${name}.`);
  }
  return value;
}

function exactObjectOptional(value, required, optional, name, code = 'INVALID_ARGUMENT') {
  if (!plainObject(value)) fail(code, `Invalid ${name}.`);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string' || (!required.includes(key) && !optional.includes(key)))) {
    fail(code, `Invalid ${name}.`);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail(code, `Invalid ${name}.`);
  }
  return value;
}

function idValue(value, name) {
  if (typeof value !== 'string' || !value || value.length > MAX_ID || value.trim() !== value ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  }
  return value;
}

function textValue(value, name, max, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  }
  if (!allowEmpty && !value.trim()) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function timestampValue(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  }
  return Math.trunc(value);
}

function revisionValue(value, name = 'expectedRevision') {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function oneOf(value, allowed, name, code = 'INVALID_ARGUMENT') {
  if (typeof value !== 'string' || !allowed.has(value)) fail(code, `Invalid ${name}.`);
  return value;
}

function parseScope(value) {
  exactObject(value, ['spaceId', 'botId'], 'scope');
  return {
    spaceId: idValue(value.spaceId, 'scope.spaceId'),
    botId: idValue(value.botId, 'scope.botId'),
  };
}

function parseConfiguration(value, scope) {
  exactObject(value, ['spaceId', 'botId', 'connectionId', 'chatId', 'mode'], 'configuration', 'INVALID_CONFIGURATION');
  const configuration = {
    spaceId: idValue(value.spaceId, 'configuration.spaceId'),
    botId: idValue(value.botId, 'configuration.botId'),
    connectionId: idValue(value.connectionId, 'configuration.connectionId'),
    chatId: idValue(value.chatId, 'configuration.chatId'),
    mode: oneOf(value.mode, MODES, 'configuration.mode', 'INVALID_CONFIGURATION'),
  };
  if (configuration.spaceId !== scope.spaceId || configuration.botId !== scope.botId) {
    fail('INVALID_CONFIGURATION', 'Configuration does not match scope.');
  }
  return configuration;
}

const INPUT_KEYS = {
  list: ['action'],
  sync: ['action'],
  detail: ['action', 'threadId'],
  draft: ['action', 'threadId'],
  send: ['action', 'threadId', 'draftId', 'expectedRevision', 'text'],
  takeover: ['action', 'threadId', 'expectedRevision'],
};

function parseAction(value) {
  if (!plainObject(value)) fail('INVALID_INPUT', 'Invalid input.');
  if (typeof value.action !== 'string' || !ACTIONS.has(value.action)) fail('INVALID_INPUT', 'Unknown action.');
  return value.action;
}

function parseInput(value, action) {
  exactObject(value, INPUT_KEYS[action], 'input');
  const input = { action };
  if (action === 'detail' || action === 'draft') {
    input.threadId = idValue(value.threadId, 'threadId');
  }
  if (action === 'send') {
    input.threadId = idValue(value.threadId, 'threadId');
    input.draftId = idValue(value.draftId, 'draftId');
    input.expectedRevision = revisionValue(value.expectedRevision);
    input.text = textValue(value.text, 'text', MAX_TEXT, false);
  }
  if (action === 'takeover') {
    input.threadId = idValue(value.threadId, 'threadId');
    input.expectedRevision = revisionValue(value.expectedRevision);
  }
  return input;
}

function normalizeTransportMessage(value, configuration) {
  exactObjectOptional(
    value,
    ['id', 'chatId', 'actor', 'text', 'at'],
    ['author'],
    'transport message',
    'INVALID_TRANSPORT',
  );
  const message = {
    id: idValue(value.id, 'transport message id'),
    chatId: idValue(value.chatId, 'transport message chatId'),
    actor: oneOf(value.actor, ACTORS, 'transport message actor', 'INVALID_TRANSPORT'),
    text: textValue(value.text, 'transport message text', MAX_TEXT, true),
    at: timestampValue(value.at, 'transport message at'),
  };
  if (message.chatId !== configuration.chatId) {
    fail('INVALID_TRANSPORT', 'Transport returned a message from another conversation.');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'author')) {
    message.author = textValue(value.author, 'transport message author', MAX_AUTHOR, false);
  }
  return message;
}

function threadView(row) {
  return { id: row.id, label: row.label, status: row.status, revision: row.revision };
}

function messageView(row) {
  const view = { id: row.id, actor: row.actor, text: row.text, state: row.state, at: row.at };
  if (row.author !== null && row.author !== undefined) view.author = row.author;
  return view;
}

function draftView(row) {
  return row ? { id: row.id, text: row.text, revision: row.revision } : null;
}

function createFeishuCustomerPilot({ file, transport, draftReply, isCurrentDraft, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file || file.includes('\0')) fail('INVALID_ARGUMENT', 'Invalid file.');
  if (!transport || typeof transport.list !== 'function' || typeof transport.send !== 'function') {
    fail('INVALID_ARGUMENT', 'Invalid transport.');
  }
  if (typeof draftReply !== 'function') fail('INVALID_ARGUMENT', 'Invalid draftReply.');
  if (typeof now !== 'function') fail('INVALID_ARGUMENT', 'Invalid now.');

  const location = file === ':memory:' ? file : path.resolve(file);
  if (location !== ':memory:') {
    fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
    try {
      const stat = fs.lstatSync(location);
      if (!stat.isFile() || stat.isSymbolicLink()) fail('INVALID_ARGUMENT', 'Invalid file.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const db = new DatabaseSync(location);
  if (location !== ':memory:') {
    try { fs.chmodSync(location, 0o600); } catch { /* best effort */ }
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA foreign_keys = ON;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) fail('UNSUPPORTED_SCHEMA', 'Unsupported Feishu pilot schema.');
    if (version === 0) {
    db.exec(SCHEMA);
    if (!db.prepare('PRAGMA table_info(drafts)').all().some(column => column.name === 'basis')) {
      db.exec('ALTER TABLE drafts ADD COLUMN basis TEXT');
    }
      db.exec('PRAGMA user_version = 1;');
    }
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }

  let closed = false;
  let sealed = false;

  function timestamp() {
    const value = now();
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      fail('INVALID_ARGUMENT', 'Invalid now().');
    }
    return Math.trunc(value);
  }

  function assertOpen() {
    if (closed) fail('CLOSED', 'Feishu customer pilot is closed.');
    if (sealed) fail('STORE_UNCERTAIN', 'A previous write could not be confirmed; reopen before continuing.');
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already settled */ }
      throw error;
    }
  }

  function threadByConfig(scope, configuration) {
    return db.prepare('SELECT * FROM threads WHERE space_id=? AND bot_id=? AND connection_id=? AND chat_id=?')
      .get(scope.spaceId, scope.botId, configuration.connectionId, configuration.chatId);
  }

  function threadById(id) {
    return db.prepare('SELECT * FROM threads WHERE id=?').get(id);
  }

  function ensureThread(scope, configuration) {
    return tx(() => {
      let row = threadByConfig(scope, configuration);
      if (row) return row;
      const ts = timestamp();
      db.prepare(`INSERT OR IGNORE INTO threads(
        id, space_id, bot_id, connection_id, chat_id, label, status, revision, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        randomUUID(),
        scope.spaceId,
        scope.botId,
        configuration.connectionId,
        configuration.chatId,
        THREAD_LABEL,
        'active',
        0,
        ts,
        ts,
      );
      row = threadByConfig(scope, configuration);
      if (!row) fail('STORE_UNCERTAIN', 'Thread could not be created.');
      return row;
    });
  }

  function assertThread(scope, configuration, threadId) {
    const row = db.prepare(`SELECT * FROM threads
      WHERE id=? AND space_id=? AND bot_id=? AND connection_id=? AND chat_id=?`)
      .get(threadId, scope.spaceId, scope.botId, configuration.connectionId, configuration.chatId);
    if (!row) fail('UNKNOWN_THREAD', 'Unknown conversation.');
    return row;
  }

  // A host may replace the connection or rebind the chat. Old work must not
  // become sendable through the new configuration, so stale drafts are
  // invalidated and pending sends are recorded as unknown without dispatch.
  function reconcile(scope, configuration) {
    tx(() => {
      const ts = timestamp();
      db.prepare(`UPDATE messages SET state='unknown', updated_at=?
        WHERE direction='out' AND state='sending' AND thread_id IN (
          SELECT id FROM threads
          WHERE space_id=? AND bot_id=? AND (connection_id<>? OR chat_id<>?)
        )`).run(ts, scope.spaceId, scope.botId, configuration.connectionId, configuration.chatId);
      const stale = db.prepare(`SELECT t.id FROM threads t
        JOIN drafts d ON d.thread_id=t.id
        WHERE t.space_id=? AND t.bot_id=? AND (t.connection_id<>? OR t.chat_id<>?)`)
        .all(scope.spaceId, scope.botId, configuration.connectionId, configuration.chatId);
      for (const row of stale) {
        db.prepare('DELETE FROM drafts WHERE thread_id=?').run(row.id);
        db.prepare('UPDATE threads SET revision=revision+1, updated_at=? WHERE id=?').run(ts, row.id);
      }
    });
  }

  function readMessages(threadId) {
    return db.prepare('SELECT id, actor, text, state, at, author FROM messages WHERE thread_id=? ORDER BY at ASC, seq ASC')
      .all(threadId)
      .map(messageView);
  }

  function readDraft(threadId) {
    return db.prepare('SELECT id, text, revision, basis FROM drafts WHERE thread_id=?').get(threadId);
  }

  function latestAnchor(threadId) {
    const customer = db.prepare(`SELECT external_id FROM messages
      WHERE thread_id=? AND direction='in' AND actor='customer' AND external_id IS NOT NULL
      ORDER BY at DESC, seq DESC LIMIT 1`).get(threadId);
    if (customer) return customer.external_id;
    const any = db.prepare(`SELECT external_id FROM messages
      WHERE thread_id=? AND direction='in' AND external_id IS NOT NULL
      ORDER BY at DESC, seq DESC LIMIT 1`).get(threadId);
    return any ? any.external_id : null;
  }

  function list(scope, configuration) {
    const thread = ensureThread(scope, configuration);
    return { threads: [threadView(thread)] };
  }

  function detail(scope, configuration, input) {
    const thread = assertThread(scope, configuration, input.threadId);
    return {
      thread: threadView(thread),
      messages: readMessages(thread.id),
      draft: draftView(readDraft(thread.id)),
    };
  }

  async function sync(scope, configuration) {
    const thread = ensureThread(scope, configuration);
    let raw;
    try {
      raw = await transport.list({ configuration: { ...configuration } });
    } catch {
      fail('TRANSPORT_ERROR', 'Feishu transport read failed.');
    }
    if (!Array.isArray(raw) || raw.length > MAX_MESSAGES) fail('INVALID_TRANSPORT', 'Invalid transport list.');
    const messages = raw.map(item => normalizeTransportMessage(item, configuration));

    return tx(() => {
      const current = threadById(thread.id);
      if (!current) fail('UNKNOWN_THREAD', 'Unknown conversation.');
      const ts = timestamp();
      const insert = db.prepare(`INSERT INTO messages(
        id, thread_id, external_id, direction, actor, text, state, at, author,
        draft_id, operation_id, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)`);
      let added = 0;
      let meaningful = false;
      for (const message of messages) {
        const existing = db.prepare('SELECT 1 AS found FROM messages WHERE thread_id=? AND external_id=?')
          .get(thread.id, message.id);
        if (existing) continue;
        insert.run(
          randomUUID(),
          thread.id,
          message.id,
          'in',
          message.actor,
          message.text,
          'received',
          message.at,
          message.author ?? null,
          ts,
          ts,
        );
        added += 1;
        if (message.actor === 'customer' || message.actor === 'human') meaningful = true;
      }

      let draftInvalidated = false;
      if (meaningful) {
        if (readDraft(thread.id)) {
          db.prepare('DELETE FROM drafts WHERE thread_id=?').run(thread.id);
          draftInvalidated = true;
        }
        db.prepare('UPDATE threads SET revision=revision+1, updated_at=? WHERE id=?').run(ts, thread.id);
      }
      return { thread: threadView(threadById(thread.id)), added, draftInvalidated };
    });
  }

  async function draft(scope, configuration, input) {
    const thread = assertThread(scope, configuration, input.threadId);
    if (thread.status === 'taken_over') fail('TAKEN_OVER', 'Bot drafting is stopped for this conversation.');
    const revision = thread.revision;
    const messages = readMessages(thread.id);
    const reply = await draftReply({
      scope: { ...scope },
      threadId: thread.id,
      messages,
      configuration: { ...configuration },
    });
    const text = typeof reply === 'string' ? reply : reply?.text;
    const basis = typeof reply === 'object' && reply?.basis ? JSON.stringify(reply.basis) : null;
    if (basis && basis.length > 8192) fail('INVALID_DRAFT', 'Draft references are invalid.');
    if (isCurrentDraft && (!basis || !isCurrentDraft(scope, JSON.parse(basis)))) fail('DRAFT_STALE', 'Draft sources changed.');
    if (typeof text !== 'string' || text.length > MAX_TEXT || text.includes('\0') || !text.trim()) {
      fail('INVALID_DRAFT', 'Draft reply is invalid.');
    }

    return tx(() => {
      const current = threadById(thread.id);
      if (!current) fail('UNKNOWN_THREAD', 'Unknown conversation.');
      if (current.status === 'taken_over') fail('TAKEN_OVER', 'Bot drafting is stopped for this conversation.');
      if (current.revision !== revision) {
        fail('REVISION_CONFLICT', 'Conversation changed while drafting.', { currentRevision: current.revision });
      }
      const ts = timestamp();
      db.prepare('DELETE FROM drafts WHERE thread_id=?').run(thread.id);
      const id = randomUUID();
      const nextRevision = current.revision + 1;
      db.prepare('INSERT INTO drafts(thread_id, id, text, revision, created_at, basis) VALUES(?,?,?,?,?,?)')
        .run(thread.id, id, text, nextRevision, ts, basis);
      db.prepare('UPDATE threads SET revision=?, updated_at=? WHERE id=?').run(nextRevision, ts, thread.id);
      return {
        thread: threadView(threadById(thread.id)),
        draft: { id, text, revision: nextRevision },
      };
    });
  }

  async function send(scope, configuration, input) {
    const thread = assertThread(scope, configuration, input.threadId);
    if (thread.status === 'taken_over') fail('TAKEN_OVER', 'Bot sending is stopped for this conversation.');

    const prepared = tx(() => {
      const current = threadById(thread.id);
      if (!current) fail('UNKNOWN_THREAD', 'Unknown conversation.');
      if (current.status === 'taken_over') fail('TAKEN_OVER', 'Bot sending is stopped for this conversation.');
      const draftRow = readDraft(thread.id);
      if (!draftRow || draftRow.id !== input.draftId) fail('DRAFT_STALE', 'Draft is no longer current.');
      if (draftRow.revision !== input.expectedRevision || current.revision !== input.expectedRevision) {
        fail('REVISION_CONFLICT', 'Conversation changed since the draft was reviewed.', {
          currentRevision: current.revision,
        });
      }
      if (isCurrentDraft && (!draftRow.basis || !isCurrentDraft(scope, JSON.parse(draftRow.basis)))) {
        fail('DRAFT_STALE', 'Draft sources changed.');
      }

      const ts = timestamp();
      const edited = input.text !== draftRow.text;
      const actor = edited ? 'human' : 'bot';
      const author = edited ? 'Human (edited)' : 'Bot (approved by human)';
      const messageId = randomUUID();
      db.prepare(`INSERT INTO messages(
        id, thread_id, external_id, direction, actor, text, state, at, author,
        draft_id, operation_id, created_at, updated_at
      ) VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,?)`).run(
        messageId,
        thread.id,
        'out',
        actor,
        input.text,
        'sending',
        ts,
        author,
        draftRow.id,
        draftRow.id,
        ts,
        ts,
      );
      db.prepare('DELETE FROM drafts WHERE thread_id=?').run(thread.id);
      const nextRevision = current.revision + 1;
      db.prepare('UPDATE threads SET revision=?, updated_at=? WHERE id=?').run(nextRevision, ts, thread.id);
      return {
        thread: threadView(threadById(thread.id)),
        message: { id: messageId, actor, text: input.text, state: 'sending', at: ts, author },
        anchorId: latestAnchor(thread.id),
        operationId: draftRow.id,
        basis: draftRow.basis,
      };
    });

    let externalId = null;
    try {
      const result = await transport.send({
        configuration: { ...configuration },
        anchorId: prepared.anchorId,
        text: input.text,
        operationId: prepared.operationId,
        ...(isCurrentDraft ? { beforeSend: () => {
          const current = threadById(thread.id);
          if (!current || current.status === 'taken_over' || current.revision !== prepared.thread.revision ||
              !isCurrentDraft(scope, JSON.parse(prepared.basis))) fail('DRAFT_STALE', 'Draft sources changed.');
        }} : {}),
      });
      if (result && typeof result.id === 'string' && result.id && result.id.length <= MAX_ID &&
          result.id.trim() === result.id && !/[\u0000-\u001f\u007f]/u.test(result.id)) {
        externalId = result.id;
      }
    } catch {
      externalId = null;
    }

    if (closed) return { thread: prepared.thread, message: prepared.message };
    try {
      return tx(() => {
        const ts = timestamp();
        if (externalId) {
          // A concurrent sync may have imported the provider echo before the
          // send result was known. Keep the local outbound row as the single
          // authoritative copy.
          db.prepare("DELETE FROM messages WHERE thread_id=? AND external_id=? AND direction='in'")
            .run(thread.id, externalId);
          db.prepare('UPDATE messages SET external_id=?, state=?, updated_at=? WHERE id=?')
            .run(externalId, 'sent', ts, prepared.message.id);
        } else {
          db.prepare('UPDATE messages SET state=?, updated_at=? WHERE id=?')
            .run('unknown', ts, prepared.message.id);
        }
        const row = db.prepare('SELECT id, actor, text, state, at, author FROM messages WHERE id=?')
          .get(prepared.message.id);
        return { thread: threadView(threadById(thread.id)), message: messageView(row) };
      });
    } catch {
      sealed = true;
      fail('STORE_UNCERTAIN', 'Send result could not be confirmed locally; reopen before continuing.');
    }
  }

  function takeover(scope, configuration, input) {
    const thread = assertThread(scope, configuration, input.threadId);
    return tx(() => {
      const current = threadById(thread.id);
      if (!current) fail('UNKNOWN_THREAD', 'Unknown conversation.');
      if (current.revision !== input.expectedRevision) {
        fail('REVISION_CONFLICT', 'Conversation changed since review.', { currentRevision: current.revision });
      }
      if (current.status === 'taken_over') return { thread: threadView(current) };
      const ts = timestamp();
      db.prepare('DELETE FROM drafts WHERE thread_id=?').run(thread.id);
      const nextRevision = current.revision + 1;
      db.prepare("UPDATE threads SET status='taken_over', revision=?, updated_at=? WHERE id=?")
        .run(nextRevision, ts, thread.id);
      return { thread: threadView(threadById(thread.id)) };
    });
  }

  async function command(scopeValue, inputValue, configurationValue) {
    assertOpen();
    const scope = parseScope(scopeValue);
    const configuration = parseConfiguration(configurationValue, scope);
    const action = parseAction(inputValue);
    const input = parseInput(inputValue, action);
    reconcile(scope, configuration);
    switch (action) {
      case 'list': return list(scope, configuration);
      case 'detail': return detail(scope, configuration, input);
      case 'sync': return sync(scope, configuration);
      case 'draft': return draft(scope, configuration, input);
      case 'send': return send(scope, configuration, input);
      case 'takeover': return takeover(scope, configuration, input);
      default: fail('INVALID_INPUT', 'Unknown action.');
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* already closed */ }
  }

  // Any send left in the sending state by a previous process is unknown. It is
  // never re-dispatched; the host must create a new draft to send again.
  try {
    db.prepare("UPDATE messages SET state='unknown', updated_at=? WHERE direction='out' AND state='sending'")
      .run(timestamp());
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }

  return { command, close };
}

module.exports = { createFeishuCustomerPilot };
