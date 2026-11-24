'use strict';

// Read-only discovery and import of conversations that already live on this
// Mac. Sources are never modified, never executed, and never uploaded. The
// renderer only receives bounded, redacted text previews.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createAgentHistoryAdapter } = require('./agent-history-adapter');
const { defaultAgentHomes } = require('./agent-history-catalog');
const { readMagpieIndex } = require('./magpie-session-index');
const { SECRET_PATTERNS, redactSecrets } = require('./secret-redactor');

const DEFAULT_GROK_STORE = path.join(os.homedir(), 'Library', 'Application Support', 'Grok Bot', 'sand-client-persistence');
const MAX_SESSIONS = 300;
const MAX_MESSAGES = 800;
const PREVIEW_MESSAGES = 8;
const SOURCE_CACHE_MS = 30 * 1000;
const MAX_BLOB_BYTES = 16 * 1024 * 1024;

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function mergeMessages(existing, incoming) {
  const messages = Array.isArray(existing) ? existing.slice() : [];
  const keys = new Set(messages.map(message => message && message.importedFrom && message.importedFrom.key)
    .filter(key => typeof key === 'string'));
  const ids = new Set(messages.map(message => message && message.id));
  let added = 0;
  let skipped = 0;
  for (const message of Array.isArray(incoming) ? incoming : []) {
    if (!message || !message.importedFrom || typeof message.importedFrom.key !== 'string') { skipped += 1; continue; }
    if (keys.has(message.importedFrom.key) || ids.has(message.id)) { skipped += 1; continue; }
    keys.add(message.importedFrom.key);
    ids.add(message.id);
    messages.push(message);
    added += 1;
  }
  return { messages, added, skipped };
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function decodeGrokKey(filename) {
  const value = filename.replace(/\.blob$/i, '').toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let buffer = 0;
  const bytes = [];
  for (const char of value) {
    const index = B32.indexOf(char);
    if (index < 0) throw new Error('invalid base32 key');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function readJson(file) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_BLOB_BYTES) {
    throw Object.assign(new Error('invalid blob file'), { code: 'MEMORY_BLOB_UNSAFE' });
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_BLOB_BYTES || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw Object.assign(new Error('blob file changed'), { code: 'MEMORY_BLOB_UNSAFE' });
    }
    const buf = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function richText(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const doc = JSON.parse(value);
    const parts = [];
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.text === 'string') parts.push(node.text);
      if (Array.isArray(node.content)) node.content.forEach(visit);
    };
    visit(doc);
    return parts.join('');
  } catch (_) {
    return '';
  }
}

function iso(value) {
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}

function historyItemRole(kind) {
  if (kind === 'user') return 'user';
  if (kind === 'assistant') return 'bot';
  return null;
}

function grokEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.kind === 'event') return null;
  if (entry.kind === 'user-attachment') {
    const name = entry.file_name || entry.fileName || '附件';
    return { role: 'user', text: `[附件] ${name}` };
  }
  if (entry.kind === 'send-message') {
    const message = entry.message && typeof entry.message === 'object' ? entry.message : null;
    if (!message) return null;
    if (message.type === 'attachment') {
      const name = message.file_name || message.fileName || message.alt || '附件';
      return { role: 'bot', text: `[附件] ${name}` };
    }
    if (typeof message.content === 'string' && message.content.trim()) return { role: 'bot', text: message.content };
    return null;
  }
  if (entry.kind !== 'message') return null;
  let text = typeof entry.content === 'string' ? entry.content : '';
  if (!text.trim()) text = richText(entry.richText);
  if (!text.trim()) return null;
  // send-message is this agent's user-facing reply. A message with fromAgent
  // is an inbound agent handoff, not a human prompt; keep it on the Bot side
  // so long reports retain their Markdown layout after import.
  const role = entry.role === 'assistant' || entry.fromAgent || entry.toAgent
    ? 'bot'
    : entry.role === 'user' ? 'user' : null;
  return role ? { role, text } : null;
}

class GrokBotSource {
  constructor(directory) {
    this.directory = directory;
    this.id = 'grok-bot';
    this.label = 'Grok Bot';
  }

  available() {
    try {
      const stat = fs.lstatSync(this.directory);
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch (_) {
      return false;
    }
  }

  transcripts() {
    this._lastError = null;
    if (!this.available()) return [];
    let files;
    try {
      files = fs.readdirSync(this.directory).filter(name => name.endsWith('.blob'));
    } catch (error) {
      this._lastError = error?.code || 'GROK_STORE_UNREADABLE';
      return [];
    }
    const rows = [];
    for (const file of files) {
      let key;
      try { key = decodeGrokKey(file); } catch (_) { continue; }
      const marker = '.transcript.replicas.';
      if (!key.includes(marker)) continue;
      const agentId = key.slice(key.lastIndexOf(marker) + marker.length);
      try {
        const raw = readJson(path.join(this.directory, file));
        const value = raw && raw.value;
        const entries = Array.isArray(value && value.entries) ? value.entries : [];
        const messages = [];
        entries.forEach((entry, index) => {
          const parsed = grokEntry(entry);
          if (!parsed) return;
          const text = String(parsed.text || '').trim();
          if (!text) return;
          const ts = Number.isSafeInteger(entry.timestampMs) ? entry.timestampMs : null;
          messages.push({
            role: parsed.role,
            text,
            ts,
            nativeId: Number.isSafeInteger(entry.seq) ? `seq-${entry.seq}` : `entry-${index}`,
            model: null
          });
        });
        if (!messages.length) continue;
        const roster = this.roster();
        messages.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        const updated = messages[messages.length - 1].ts || Number(value && value.persistedAt) || 0;
        rows.push({
          id: agentId,
          title: redactSecrets(roster.get(agentId) || `Grok · ${agentId.slice(0, 8)}`).text.slice(0, 160),
          messageCount: messages.length,
          updatedAt: iso(updated),
          model: null,
          messages
        });
      } catch (_) {
        // A single unreadable replica must not hide the rest of the store.
      }
    }
    return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  roster() {
    if (this._roster) return this._roster;
    const map = new Map();
    let files = [];
    try {
      files = fs.readdirSync(this.directory).filter(name => name.endsWith('.blob'));
    } catch (_) {
      this._roster = map;
      return map;
    }
    for (const file of files) {
      let key;
      try { key = decodeGrokKey(file); } catch (_) { continue; }
      if (!key.endsWith('.roster.last-roster')) continue;
      try {
        const raw = readJson(path.join(this.directory, file));
        const rows = raw && raw.value && raw.value.rows;
        const list = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? Object.values(rows) : [];
        for (const row of list) {
          if (row && typeof row.id === 'string' && typeof row.name === 'string') map.set(row.id, row.name);
        }
      } catch (_) {}
    }
    this._roster = map;
    return map;
  }
}

function createMigrator({ grokStore = DEFAULT_GROK_STORE, homes, magpieIndexPath } = {}) {
  const seedHomes = homes === undefined ? defaultAgentHomes() : homes;
  const magpie = magpieIndexPath === false
    ? { available: false, sessionCount: 0, agentCount: 0, byAgent: {}, homes: [], titles: new Map() }
    : readMagpieIndex({ ...(magpieIndexPath ? { file: magpieIndexPath } : {}), homes: seedHomes });
  const extraHomes = magpie.homes.filter(home => !seedHomes.some(existing =>
    existing.runtime === home.runtime && path.resolve(existing.path) === path.resolve(home.path)))
    .slice(0, Math.max(0, 32 - seedHomes.length));
  const allHomes = seedHomes.concat(extraHomes);
  const grok = new GrokBotSource(grokStore);
  let adapter = null;
  let cachedSources = null;
  let cachedAt = 0;

  function agentAdapter() {
    if (!adapter) adapter = createAgentHistoryAdapter({ homes: allHomes });
    return adapter;
  }

  function sources() {
    if (cachedSources && Date.now() - cachedAt < SOURCE_CACHE_MS) return cachedSources;
    const rows = [];
    const warnings = [];
    const grokAvailable = grok.available();
    let grokRows = [];
    if (grokAvailable) {
      try {
        grokRows = grok.transcripts();
      } catch (error) {
        grok._lastError = error?.code || 'GROK_STORE_UNREADABLE';
      }
      if (grok._lastError) warnings.push(grok._lastError);
    }
    rows.push({
      id: grok.id,
      kind: 'grok-bot',
      label: grok.label,
      status: !grokAvailable ? 'missing' : grok._lastError ? 'unavailable' : (grokRows.length ? 'available' : 'empty'),
      sessionCount: grokRows.length,
      detail: grok.directory
    });
    try {
      for (const source of agentAdapter().discoverSources()) {
        if (!source || !source.id) continue;
        if (!['available', 'partial'].includes(String(source.status))) continue;
        if (source.threadCount === 0) continue;
        rows.push({
          id: source.id,
          kind: 'agent',
          label: source.label,
          status: String(source.status),
          sessionCount: Number.isFinite(source.threadCount) ? source.threadCount : null,
          detail: source.sourceType || ''
        });
      }
    } catch (error) {
      warnings.push(error.code || 'AGENT_HISTORY_UNAVAILABLE');
    }
    cachedSources = {
      sources: rows,
      warnings,
      magpie: {
        available: magpie.available === true,
        sessionCount: magpie.sessionCount || 0,
        agentCount: magpie.agentCount || 0,
        addedSources: extraHomes.length
      }
    };
    cachedAt = Date.now();
    return cachedSources;
  }

  function sourceById(id) {
    const row = sources().sources.find(source => source.id === id);
    if (!row) throw Object.assign(new Error('没有这个会话来源'), { code: 'MEMORY_SOURCE_NOT_FOUND' });
    return row;
  }

  function sessions(sourceId) {
    const source = sourceById(sourceId);
    if (sourceId === grok.id) {
      return {
        source,
        sessions: grok.transcripts().slice(0, MAX_SESSIONS).map(row => ({
          id: row.id, title: row.title, updatedAt: row.updatedAt, messageCount: row.messageCount, model: row.model
        })),
        warnings: []
      };
    }
    const items = [];
    let cursor = null;
    const warnings = [];
    do {
      const page = agentAdapter().listThreads(sourceId, { allProjects: true, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const thread of page.items || []) {
        const fallback = magpie.titles && magpie.titles.get(String(thread.sourceType || '') + '|' + String(thread.nativeId || ''));
        const title = thread.title && !/^Untitled conversation$/i.test(thread.title)
          ? thread.title
          : (fallback ? redactSecrets(fallback).text.slice(0, 160) : thread.title);
        items.push({
          id: thread.id,
          title: redactSecrets(title || '').text.slice(0, 160),
          updatedAt: thread.updatedAt || null,
          messageCount: null,
          model: thread.model || null
        });
      }
      for (const warning of page.warnings || []) if (!warnings.includes(warning)) warnings.push(warning);
      cursor = page.nextCursor || null;
    } while (cursor && items.length < MAX_SESSIONS);
    return { source, sessions: items.slice(0, MAX_SESSIONS), warnings };
  }

  function read(sourceId, sessionId) {
    const source = sourceById(sourceId);
    if (sourceId === grok.id) {
      const row = grok.transcripts().find(item => item.id === sessionId);
      if (!row) throw Object.assign(new Error('会话已不存在'), { code: 'MEMORY_SESSION_NOT_FOUND' });
      const messages = row.messages.slice(-MAX_MESSAGES);
      return {
        source,
        session: { id: row.id, title: row.title, updatedAt: row.updatedAt },
        messages,
        coverage: { status: row.messages.length > messages.length ? 'partial' : 'complete', reason: row.messages.length > messages.length ? 'MESSAGE_LIMIT' : null }
      };
    }
    const messages = [];
    let cursor = null;
    let coverage = null;
    do {
      const page = agentAdapter().readThread(sourceId, sessionId, { limit: 100, ...(cursor ? { cursor } : {}) });
      for (const item of page.items || []) {
        const role = historyItemRole(item.kind);
        if (!role) continue;
        messages.push({
          role,
          text: item.text || '',
          ts: item.timestamp ? Date.parse(item.timestamp) : null,
          nativeId: String(item.id || ''),
          model: item.model || null,
          redactions: Number(item.redactions) || 0
        });
      }
      coverage = page.coverage || null;
      cursor = page.nextCursor || null;
    } while (cursor && messages.length < MAX_MESSAGES);
    const kept = messages.slice(-MAX_MESSAGES);
    const firstUser = messages.find(m => m.role === 'user')?.text || '';
    return {
      source,
      session: { id: sessionId, title: firstUser ? redactSecrets(firstUser).text.slice(0, 80) : '', updatedAt: null },
      messages: kept,
      coverage: (Boolean(cursor) || kept.length < messages.length) ? { status: 'partial', reason: 'MESSAGE_LIMIT' } : coverage
    };
  }

  function convert({ sourceId, sessionId, messages }) {
    const out = [];
    let redactions = 0;
    messages.forEach((message, index) => {
      const clean = redactSecrets(message.text);
      const text = clean.text.trim();
      if (!text) return;
      redactions += clean.hits + (Number(message.redactions) || 0);
      const nativeId = message.nativeId || `index-${index}`;
      const key = digest(`${sourceId}|${sessionId}|${nativeId}`);
      const ts = Number.isFinite(message.ts) ? message.ts : Date.now() + index;
      out.push({
        id: `msg_mig_${key.slice(0, 24)}`,
        role: message.role === 'user' ? 'user' : 'bot',
        text: text.slice(0, 32768),
        ts,
        ...(message.model ? { model: String(message.model).slice(0, 120) } : {}),
        importedFrom: { schema: 1, sourceId, sessionId, nativeId, key }
      });
    });
    return { messages: out, redactions };
  }

  function preview(sourceId, sessionId) {
    const result = read(sourceId, sessionId);
    let redactions = 0;
    const usable = result.messages.filter(message => String(message.text || '').trim());
    const rows = usable.slice(0, PREVIEW_MESSAGES).map(message => {
      const clean = redactSecrets(message.text);
      redactions += clean.hits + (Number(message.redactions) || 0);
      return { role: message.role, text: clean.text.slice(0, 1200), ts: message.ts };
    });
    return {
      source: result.source,
      session: result.session,
      total: usable.length,
      coverage: result.coverage,
      redactions,
      messages: rows
    };
  }

  return { sources, sessions, read, convert, preview, magpie, resetCache: () => { cachedSources = null; adapter = null; grok._roster = null; } };
}

module.exports = { createMigrator, redactSecrets, mergeMessages, decodeGrokKey, grokEntry, historyItemRole, DEFAULT_GROK_STORE, MAX_MESSAGES, MAX_SESSIONS };
