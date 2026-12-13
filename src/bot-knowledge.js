'use strict';

// Bot knowledge: local plaintext Markdown bodies stored next to a SQLite
// index. FTS5 trigram covers candidate lookup for terms of three or more
// characters; shorter Chinese tokens fall back to a bounded literal scan.
// Scope (spaceId, botId) is resolved by the host and never widened here.
// Every mutation is revision-checked (CAS) and every projection is scoped,
// so rows owned by another space or Bot are neither listed nor addressable.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { runImmediateTransaction } = require('./persistence');
const { looksLikeSecretValue } = require('./protocol-sanitizer');

const LIBRARIES = new Set(['shared', 'bot']);
const KINDS = new Set(['knowledge', 'script']);
const STATUSES = new Set(['draft', 'published']);

const MAX_ID = 128;
const MAX_TITLE = 200;
const MAX_BODY = 100_000;
const MAX_SOURCE = 2_000;
const MAX_STYLE = 4_000;
const MAX_QUERY = 200;
const MAX_TERM = 40;
const MAX_TERMS = 8;
const LIST_LIMIT = 200;
const CANDIDATE_LIMIT = 400;
const CONTEXT_LIMIT = 12;
const CONTEXT_BODY_LIMIT = 8_000;
const MAX_IMPORT_FILES = 80;
const MAX_IMPORT_DOCUMENTS = 240;
const WIKI_LINK = /\[([^\[\]\r\n]*)\]\(botstudio:\/\/wiki\/(page|task)\/([\w.:-]{1,128})\)/g;
const WIKI_ID = /^[\w.:-]{1,128}$/;
const WIKI_PREFIX = 'botstudio://wiki/';
const WIKI_LINK_LIMIT = 24;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS knowledge_entries (
    space_id TEXT NOT NULL,
    owner_bot_id TEXT NOT NULL,
    id TEXT NOT NULL,
    library TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    source TEXT NOT NULL,
    external INTEGER NOT NULL,
    status TEXT NOT NULL,
    withdrawn INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    import_key TEXT NOT NULL DEFAULT '',
    import_source_id TEXT NOT NULL DEFAULT '',
    import_replaced INTEGER NOT NULL DEFAULT 0,
    wiki_tasks TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (space_id, owner_bot_id, id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_entries_space_id ON knowledge_entries(space_id, id);
  CREATE INDEX IF NOT EXISTS knowledge_entries_scope ON knowledge_entries(space_id, owner_bot_id, library, withdrawn, status);
  CREATE TABLE IF NOT EXISTS knowledge_styles (
    space_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    value TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (space_id, bot_id)
  );
  CREATE TABLE IF NOT EXISTS knowledge_import_revisions (
    space_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (space_id, bot_id)
  );
  CREATE TABLE IF NOT EXISTS knowledge_reflection_evidence (
    space_id TEXT NOT NULL,
    owner_bot_id TEXT NOT NULL,
    instance_id TEXT NOT NULL,
    feedback_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    entry_revision INTEGER NOT NULL,
    content_digest TEXT NOT NULL,
    method_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    evidence_digest TEXT NOT NULL,
    outcome TEXT NOT NULL,
    settled_at INTEGER NOT NULL,
    rule_version INTEGER NOT NULL,
    PRIMARY KEY (space_id, owner_bot_id, instance_id, feedback_id)
  );
  CREATE INDEX IF NOT EXISTS knowledge_reflection_page
    ON knowledge_reflection_evidence(space_id, owner_bot_id, entry_id, instance_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(entry_rowid UNINDEXED, title, body, tokenize = 'trigram');
`;

const TERM_SPLIT = /[\s,，。、;；:：!！?？"'“”‘’()（）[\]{}<>《》~@#$%^&*+=|\\/]+/;
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /(?:["']?(?:api[_-]?key|password|x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?)\s*[:=]\s*(?!\[REDACTED(?:_KEY)?\]|\[redacted\]|["']\[REDACTED(?:_KEY)?\]["']|["']\[redacted\]["'])(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|[^\s"',;]{6,})/i,
];

function fail(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) Object.assign(error, details);
  throw error;
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function text(value, name, max, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  if (!allowEmpty && !value.trim()) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function oneOf(value, allowed, name) {
  if (typeof value !== 'string' || !allowed.has(value)) fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function boolean(value, name) {
  if (typeof value !== 'boolean') fail('INVALID_ARGUMENT', `Invalid ${name}.`);
  return value;
}

function revision(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', 'Invalid expectedRevision.');
  return value;
}

function conflict(currentRevision) {
  fail('REVISION_CONFLICT', 'Revision conflict.', { currentRevision });
}

function guardSecrets(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    if (looksLikeSecretValue(value, { includeXApiKey: true })) {
      fail('INVALID_ARGUMENT', 'Secret material is not accepted.');
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(value)) fail('INVALID_ARGUMENT', 'Secret material is not accepted.');
    }
  }
}

function importKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function splitTerms(query) {
  const terms = [];
  for (const raw of query.split(TERM_SPLIT)) {
    if (!raw) continue;
    const points = Array.from(raw);
    terms.push(points.length > MAX_TERM ? points.slice(0, MAX_TERM).join('') : raw);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, match => '\\' + match);
}

function entryView(row) {
  return {
    id: row.id,
    library: row.library,
    kind: row.kind,
    title: row.title,
    body: row.body,
    source: row.source,
    external: row.external === 1,
    status: row.status,
    revision: row.revision,
    ...(row.import_key ? { imported: true } : {}),
  };
}

function contextView(row) {
  let body = row.body;
  let truncated = false;
  if (body.length > CONTEXT_BODY_LIMIT) {
    body = body.slice(0, CONTEXT_BODY_LIMIT);
    truncated = true;
  }
  const view = {
    id: row.id,
    documentId: row.id,
    library: row.library,
    kind: row.kind,
    title: row.title,
    body,
    source: row.source,
    external: row.external === 1,
    revision: row.revision,
  };
  if (truncated) view.truncated = true;
  return view;
}

function createBotKnowledge({ file, now = Date.now, resolveTask = () => null, listTasks = () => [] } = {}) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) fail('INVALID_ARGUMENT', 'Invalid file.');
  if (typeof now !== 'function') fail('INVALID_ARGUMENT', 'Invalid now.');

  const location = file === ':memory:' ? file : path.resolve(file);
  if (location !== ':memory:') fs.mkdirSync(path.dirname(location), { recursive: true });
  const db = new DatabaseSync(location);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  runImmediateTransaction(db, () => {
    const columns = new Set(db.prepare('PRAGMA table_info(knowledge_entries)').all().map(column => column.name));
    if (!columns.has('import_key')) {
      db.exec("ALTER TABLE knowledge_entries ADD COLUMN import_key TEXT NOT NULL DEFAULT '';");
    }
    if (!columns.has('import_source_id')) {
      db.exec("ALTER TABLE knowledge_entries ADD COLUMN import_source_id TEXT NOT NULL DEFAULT '';");
    }
    if (!columns.has('import_replaced')) {
      db.exec('ALTER TABLE knowledge_entries ADD COLUMN import_replaced INTEGER NOT NULL DEFAULT 0;');
    }
    if (!columns.has('wiki_tasks')) {
      db.exec("ALTER TABLE knowledge_entries ADD COLUMN wiki_tasks TEXT NOT NULL DEFAULT '[]';");
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS knowledge_import_active
      ON knowledge_entries(space_id, owner_bot_id, import_key)
      WHERE withdrawn = 0 AND import_key <> '';
      CREATE INDEX IF NOT EXISTS knowledge_import_source
      ON knowledge_entries(space_id, owner_bot_id, import_source_id, withdrawn, import_key)
      WHERE import_source_id <> '';`);
  });

  let closed = false;

  function assertOpen() {
    if (closed) fail('CLOSED', 'Knowledge service is closed.');
  }

  function timestamp() {
    const value = now();
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('INVALID_ARGUMENT', 'Invalid now().');
    return Math.trunc(value);
  }

  function scopeOf(scope) {
    object(scope, 'scope');
    return {
      spaceId: text(scope.spaceId, 'scope.spaceId', MAX_ID),
      botId: text(scope.botId, 'scope.botId', MAX_ID),
    };
  }

  function syncFts(rowid, title, body) {
    db.prepare('DELETE FROM knowledge_fts WHERE entry_rowid = ?').run(rowid);
    db.prepare('INSERT INTO knowledge_fts(entry_rowid, title, body) VALUES(?, ?, ?)').run(rowid, title, body);
  }

  function scopeClause(scope, { library = null, kind = null, publishedOnly = false, externalOnly = false,
    importedOnly = false, excludeImported = false } = {}) {
    const where = ['e.space_id = ?'];
    const params = [scope.spaceId];
    if (library === 'shared') {
      where.push("e.library = 'shared'");
    } else if (library === 'bot') {
      where.push("e.library = 'bot'");
      where.push('e.owner_bot_id = ?');
      params.push(scope.botId);
    } else {
      where.push("(e.library = 'shared' OR (e.library = 'bot' AND e.owner_bot_id = ?))");
      params.push(scope.botId);
    }
    where.push('e.withdrawn = 0');
    if (publishedOnly) where.push("e.status = 'published'");
    if (externalOnly) where.push("e.external = 1 AND e.import_key = ''");
    if (importedOnly) where.push("e.import_key <> ''");
    if (excludeImported) where.push("e.import_key = ''");
    if (kind) {
      where.push('e.kind = ?');
      params.push(kind);
    }
    return { sql: where.join(' AND '), params };
  }

  function scoreRow(row, terms) {
    const title = row.title.toLowerCase();
    const body = row.body.toLowerCase();
    let score = row.kind === 'script' ? 1.5 : 0;
    for (const term of terms) {
      const needle = term.toLowerCase();
      if (title.includes(needle)) score += 3;
      if (body.includes(needle)) score += 1;
    }
    return score;
  }

  function searchRows(scope, options) {
    const terms = splitTerms(options.query || '');
    const base = scopeClause(scope, options);
    const limit = options.limit;
    if (!terms.length) {
      const order = options.preferScripts
        ? "CASE WHEN e.kind = 'script' THEN 0 ELSE 1 END, e.updated_at DESC, e.id ASC"
        : 'e.updated_at DESC, e.id ASC';
      return db.prepare(`SELECT e.* FROM knowledge_entries e WHERE ${base.sql} ORDER BY ${order} LIMIT ?`)
        .all(...base.params, limit);
    }

    const longTerms = terms.filter(term => Array.from(term).length >= 3);
    const shortTerms = terms.filter(term => Array.from(term).length < 3);
    let rows;
    if (longTerms.length) {
      const match = longTerms.map(term => '"' + term.replace(/"/g, '""') + '"').join(' AND ');
      rows = db.prepare(`SELECT e.* FROM knowledge_fts f JOIN knowledge_entries e ON e.rowid = f.entry_rowid
        WHERE knowledge_fts MATCH ? AND ${base.sql} ORDER BY e.updated_at DESC, e.id ASC LIMIT ?`)
        .all(match, ...base.params, CANDIDATE_LIMIT);
    } else {
      const likes = shortTerms.map(() => "(e.title LIKE ? ESCAPE '\\' OR e.body LIKE ? ESCAPE '\\')");
      const likeParams = shortTerms.flatMap(term => {
        const pattern = '%' + escapeLike(term) + '%';
        return [pattern, pattern];
      });
      rows = db.prepare(`SELECT e.* FROM knowledge_entries e WHERE ${base.sql} AND ${likes.join(' AND ')}
        ORDER BY e.updated_at DESC, e.id ASC LIMIT ?`)
        .all(...base.params, ...likeParams, CANDIDATE_LIMIT);
    }

    if (shortTerms.length) {
      rows = rows.filter(row => {
        const haystack = (row.title + '\n' + row.body).toLowerCase();
        return shortTerms.every(term => haystack.includes(term.toLowerCase()));
      });
    }

    return rows
      .map(row => ({ row, score: scoreRow(row, terms) }))
      .sort((a, b) => b.score - a.score
        || b.row.updated_at - a.row.updated_at
        || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
      .slice(0, limit)
      .map(item => item.row);
  }

  function readStyle(scope) {
    const row = db.prepare('SELECT value, revision FROM knowledge_styles WHERE space_id = ? AND bot_id = ?')
      .get(scope.spaceId, scope.botId);
    return row ? { value: row.value, revision: row.revision } : { value: '', revision: 0 };
  }

  function list(scope, input) {
    const query = input.query === undefined ? '' : text(input.query, 'query', MAX_QUERY, true);
    const library = input.library === undefined ? null : oneOf(input.library, LIBRARIES, 'library');
    const kind = input.kind === undefined ? null : oneOf(input.kind, KINDS, 'kind');
    const rows = searchRows(scope, { query, library, kind, limit: LIST_LIMIT });
    const terms = splitTerms(query);
    const entries = rows.flatMap(row => {
      const readable = wikiView(scope, row, { editor: true });
      if (readable) {
        if (query && readable.wikiReferences?.some(ref => ref.needsReview)) return [];
        return matchesWikiTerms(readable, terms) ? [editView(readable)] : [];
      }
      if (query) return [];
      return [{ id: row.id, library: row.library, kind: row.kind, revision: row.revision,
        status: row.status, wikiBlocked: true }];
    });
    return { entries, style: readStyle(scope) };
  }

  function findOwned(scope, library, id) {
    if (library === 'shared') {
      return db.prepare(`SELECT rowid, * FROM knowledge_entries
        WHERE space_id = ? AND library = 'shared' AND id = ? AND withdrawn = 0`).get(scope.spaceId, id);
    }
    return db.prepare(`SELECT rowid, * FROM knowledge_entries
      WHERE space_id = ? AND library = 'bot' AND owner_bot_id = ? AND id = ? AND withdrawn = 0`)
      .get(scope.spaceId, scope.botId, id);
  }

  function lookup(scope, id, options) {
    const base = scopeClause(scope, options);
    return db.prepare(`SELECT e.* FROM knowledge_entries e WHERE ${base.sql} AND e.id = ?`).get(...base.params, id);
  }

  function wikiLinks(body) {
    const links = [...body.matchAll(WIKI_LINK)];
    if (links.length > WIKI_LINK_LIMIT ||
        body.replace(WIKI_LINK, '').toLowerCase().includes(WIKI_PREFIX)) return null;
    return links;
  }

  function taskProof(scope, row, links, editor) {
    const ids = [...new Set(links.filter(link => link[2] === 'task').map(link => link[3]))];
    if (!ids.length) return [];
    try {
      const evidence = JSON.parse(row.wiki_tasks);
      if (!Array.isArray(evidence) || evidence.length !== ids.length) return null;
      return ids.map(id => {
        const proof = evidence.find(item => item?.id === id);
        const task = proof && resolveTask(scope, id, { library: row.library, proof, editor });
        if (!task || proof.identity !== task.identity) throw new Error('Wiki receipt unavailable.');
        const changed = proof.version !== task.version;
        if (changed && !(editor && task.canReview))
          throw new Error('Wiki receipt unavailable.');
        return changed ? { ...task.reference, needsReview: true } : task.reference;
      });
    } catch {
      return null;
    }
  }

  function wikiView(scope, row, { editor = false, external = false, sharedOnly = false } = {}) {
    if (!row) return null;
    const links = wikiLinks(row.body);
    if (!links || (external && links.length)) return null;
    if (!links.length) return row;
    const references = taskProof(scope, row, links, editor);
    if (!references) return null;
    const related = new Set();
    const body = row.body.replace(WIKI_LINK, (match, _label, type, id) => {
      if (type === 'task') return match;
      const library = sharedOnly || row.library === 'shared' ? 'shared' : null;
      const page = lookup(scope, id, { publishedOnly: !editor, library });
      const targetLinks = page && wikiLinks(page.body);
      if (!targetLinks || !taskProof(scope, page, targetLinks, editor)) return '[关联页不可用 / Related page unavailable]';
      if (!related.has(id)) references.push({ type, id, title: page.title, revision: page.revision });
      related.add(id);
      return match;
    });
    return { ...row, body, wikiReferences: references };
  }

  function editView(row) {
    return { ...entryView(row), ...(row.wikiReferences ? { wikiReferences: row.wikiReferences } : {}) };
  }

  function evidenceForSave(scope, { body, external, id, library, status }) {
    const links = wikiLinks(body);
    if (!links || (external && links.length)) fail('WIKI_REFERENCE_INVALID', 'Wiki references must stay local.');
    const tasks = new Map();
    for (const [, , type, targetId] of links) {
      if (type === 'page') {
        const page = lookup(scope, targetId, { library: library === 'shared' ? 'shared' : null,
          publishedOnly: status === 'published' });
        if (!page || targetId === id) fail('WIKI_REFERENCE_INVALID', 'Related page is unavailable.');
      } else if (!tasks.has(targetId)) {
        const task = resolveTask(scope, targetId, { library, bind: true });
        if (!task) fail('WIKI_REFERENCE_INVALID', 'Original receipt is unavailable.');
        tasks.set(targetId, { id: targetId, identity: task.identity, version: task.version });
      }
    }
    return JSON.stringify([...tasks.values()]);
  }

  function wikiTargets(scope, input) {
    const library = oneOf(input.library, LIBRARIES, 'library');
    const pages = searchRows(scope, { library: library === 'shared' ? 'shared' : null, publishedOnly: true, limit: LIST_LIMIT })
      .filter(row => row.id !== input.id && wikiView(scope, row))
      .map(({ id, title }) => ({ id, title }));
    const tasks = listTasks(scope).map(id => resolveTask(scope, id, { library, bind: true })?.reference).filter(Boolean);
    return { pages, tasks };
  }

  function wikiOpen(scope, input) {
    const pageId = text(input.id, 'id', MAX_ID);
    const row = wikiView(scope, lookup(scope, pageId, {}), { editor: true });
    if (!row) fail('NOT_FOUND', 'Entry not found.');
    if (input.taskId === undefined) return { entry: editView(row) };
    const id = text(input.taskId, 'taskId', MAX_ID);
    const task = row.wikiReferences?.find(link => link.type === 'task' && link.id === id);
    if (!task) fail('NOT_FOUND', 'Receipt not found.');
    return { task };
  }

  function wikiRead(scope, input) {
    assertOpen();
    const resolved = scopeOf(scope);
    const filters = { library: input.sharedOnly ? 'shared' : null, publishedOnly: true };
    const projection = { sharedOnly: input.sharedOnly === true };
    if (input.id !== undefined) {
      if (!WIKI_ID.test(text(input.id, 'id', MAX_ID))) fail('INVALID_ARGUMENT', 'Invalid page ID.');
      const row = wikiView(resolved, lookup(resolved, input.id, filters), projection);
      return { page: row ? { ...entryView(row), wikiReferences: row.wikiReferences || [] } : null };
    }
    const query = text(input.query, 'query', MAX_QUERY);
    const rows = searchRows(resolved, { ...filters, query, limit: CANDIDATE_LIMIT });
    const pages = readableRows(resolved, rows, query, projection)
      .map(({ id, title, revision }) => ({ id, title, revision }));
    return { pages };
  }

  function appendReflectionEvidence(scope, { binding, feedbackId, methodId, runId, evidenceDigest, outcome, settledAt, ruleVersion }) {
    assertOpen();
    const resolved = scopeOf(scope);
    if (binding?.kind !== 'wiki' || binding.library !== 'bot') return { status: 'linked' };
    const instanceId = resolved.spaceId === 'personal' ? '' : text(scope.instanceId, 'instanceId', 200);
    const identity = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,199}$/;
    const digest = /^[a-f0-9]{64}$/;
    if (!WIKI_ID.test(binding.id || '') || !digest.test(binding.contentDigest || '') || !digest.test(evidenceDigest || '') ||
        ![feedbackId, methodId, runId].every(value => typeof value === 'string' && identity.test(value)) ||
        !['completed', 'failed'].includes(outcome) || !Number.isSafeInteger(settledAt) || settledAt <= 0 ||
        !Number.isSafeInteger(ruleVersion) || ruleVersion <= 0) fail('INVALID_ARGUMENT', 'Invalid reflection evidence.');
    const expectedRevision = revision(binding.revision);
    return runImmediateTransaction(db, () => {
      const page = wikiView(resolved, lookup(resolved, binding.id, { library: 'bot', publishedOnly: true }));
      if (!page || page.revision !== expectedRevision ||
          createHash('sha256').update(JSON.stringify(page.body)).digest('hex') !== binding.contentDigest) return { status: 'stale' };
      const key = [resolved.spaceId, resolved.botId, instanceId, feedbackId];
      const values = [page.id, expectedRevision, binding.contentDigest, methodId, runId, evidenceDigest, outcome, settledAt, ruleVersion];
      const existing = db.prepare(`SELECT entry_id, entry_revision, content_digest, method_id, run_id, evidence_digest,
        outcome, settled_at, rule_version FROM knowledge_reflection_evidence
        WHERE space_id = ? AND owner_bot_id = ? AND instance_id = ? AND feedback_id = ?`).get(...key);
      if (existing) return { status: Object.values(existing).every((value, index) => value === values[index]) ? 'duplicate' : 'conflict' };
      db.prepare('INSERT INTO knowledge_reflection_evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...key, ...values);
      return { status: 'appended' };
    });
  }

  function matchesWikiTerms(row, terms) {
    if (!row.wikiReferences) return true;
    const haystack = (row.title + '\n' + row.body).toLowerCase();
    return terms.every(term => haystack.includes(term.toLowerCase()));
  }

  function readableRows(scope, rows, query, projection) {
    const terms = splitTerms(query);
    const readable = [];
    for (const row of rows) {
      const view = wikiView(scope, row, projection);
      if (view && matchesWikiTerms(view, terms)) readable.push(view);
      if (readable.length === CONTEXT_LIMIT) break;
    }
    return readable;
  }

  function insert(scope, { library, kind, title, body, source, external, status, ts, importKey = '', importSourceId = '', wikiTasks = '[]' }) {
    const id = randomUUID();
    const ownerBotId = library === 'shared' ? '' : scope.botId;
    const info = db.prepare(`INSERT INTO knowledge_entries
      (space_id, owner_bot_id, id, library, kind, title, body, source, external, status, withdrawn, revision,
        created_at, updated_at, import_key, import_source_id, wiki_tasks)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`)
      .run(scope.spaceId, ownerBotId, id, library, kind, title, body, source, external ? 1 : 0, status, ts, ts,
        importKey, importSourceId, wikiTasks);
    syncFts(Number(info.lastInsertRowid), title, body);
    return id;
  }

  function save(scope, input) {
    const library = oneOf(input.library, LIBRARIES, 'library');
    const kind = oneOf(input.kind, KINDS, 'kind');
    const title = text(input.title, 'title', MAX_TITLE);
    const body = text(input.body, 'body', MAX_BODY);
    const source = input.source === undefined ? '' : text(input.source, 'source', MAX_SOURCE, true);
    const external = input.external === undefined ? false : boolean(input.external, 'external');
    const status = oneOf(input.status, STATUSES, 'status');
    const expectedRevision = revision(input.expectedRevision === undefined ? 0 : input.expectedRevision);
    const id = input.id === undefined || input.id === null ? null : text(input.id, 'id', MAX_ID);
    guardSecrets(title, body, source);
    const ts = timestamp();

    return runImmediateTransaction(db, () => {
      const wikiTasks = () => evidenceForSave(scope, { body, external, id, library, status });
      if (!id) {
        if (expectedRevision !== 0) conflict(0);
        const newId = insert(scope, { library, kind, title, body, source, external, status, ts, wikiTasks: wikiTasks() });
        return { entry: entryView(lookup(scope, newId, {})) };
      }
      const existing = findOwned(scope, library, id);
      if (!existing) fail('NOT_FOUND', 'Entry not found.');
      if (existing.import_key && external) fail('INVALID_ARGUMENT', 'Imported documents are private to this Bot.');
      if (existing.revision !== expectedRevision) conflict(existing.revision);
      const next = existing.revision + 1;
      db.prepare(`UPDATE knowledge_entries
          SET kind = ?, title = ?, body = ?, source = ?, external = ?, status = ?, revision = ?, updated_at = ?, wiki_tasks = ?
          WHERE rowid = ?`)
        .run(kind, title, body, source, external ? 1 : 0, status, next, ts, wikiTasks(), existing.rowid);
      syncFts(existing.rowid, title, body);
      return { entry: entryView(lookup(scope, id, {})) };
    });
  }

  function importDocuments(scope, documents) {
    assertOpen();
    const resolved = scopeOf(scope);
    if (!Array.isArray(documents) || documents.length > MAX_IMPORT_DOCUMENTS) fail('INVALID_ARGUMENT', 'Invalid import batch.');
    const ts = timestamp();
    const rows = documents.map(doc => {
      const title = text(doc.title, 'title', MAX_TITLE);
      const body = text(doc.body, 'body', MAX_BODY);
      const source = text(doc.source, 'source', MAX_SOURCE);
      guardSecrets(title, body, source);
      return { title, body, source, importKey: importKey(source, body) };
    });
    return runImmediateTransaction(db, () => {
      const existing = db.prepare(`SELECT 1 FROM knowledge_entries
        WHERE space_id = ? AND owner_bot_id = ? AND import_key = ? AND withdrawn = 0`);
      let entries = 0;
      for (const row of rows) {
        if (existing.get(resolved.spaceId, resolved.botId, row.importKey)) continue;
        insert(resolved, { ...row, library: 'bot', kind: 'knowledge', status: 'published', external: false, ts });
        entries++;
      }
      return { entries, unchanged: rows.length - entries };
    });
  }

  function importRevision(scope) {
    assertOpen();
    const resolved = scopeOf(scope);
    return db.prepare('SELECT revision FROM knowledge_import_revisions WHERE space_id = ? AND bot_id = ?')
      .get(resolved.spaceId, resolved.botId)?.revision ?? 0;
  }

  function importSources(scope, groups) {
    assertOpen();
    const resolved = scopeOf(scope);
    if (!Array.isArray(groups) || groups.length > MAX_IMPORT_FILES) fail('INVALID_ARGUMENT', 'Invalid import batch.');
    const ids = new Set();
    let documentCount = 0;
    const sources = Array.from(groups, value => {
      const group = object(value, 'import source');
      if (typeof group.id !== 'string' || !/^[0-9a-f]{64}$/.test(group.id) || ids.has(group.id)) {
        fail('INVALID_ARGUMENT', 'Invalid import source ID.');
      }
      ids.add(group.id);
      const complete = boolean(group.complete, 'import completeness');
      if (!Array.isArray(group.documents) || !group.documents.length) fail('INVALID_ARGUMENT', 'Invalid import documents.');
      documentCount += group.documents.length;
      if (documentCount > MAX_IMPORT_DOCUMENTS) fail('INVALID_ARGUMENT', 'Invalid import batch.');
      const docs = Array.from(group.documents, value => {
        const doc = object(value, 'import document');
        const title = text(doc.title, 'title', MAX_TITLE);
        const body = text(doc.body, 'body', MAX_BODY);
        const source = text(doc.source, 'source', MAX_SOURCE);
        guardSecrets(title, body, source);
        return { title, body, source, importKey: importKey(group.id, title, body) };
      });
      return { id: group.id, complete, docs };
    });
    const ts = timestamp();

    return runImmediateTransaction(db, () => {
      const owner = [resolved.spaceId, resolved.botId];
      const foundSource = db.prepare(`SELECT 1 FROM knowledge_entries
        WHERE space_id = ? AND owner_bot_id = ? AND import_source_id <> '' AND import_source_id = ? LIMIT 1`);
      const activeRows = db.prepare(`SELECT rowid, import_key, status FROM knowledge_entries
        WHERE space_id = ? AND owner_bot_id = ? AND import_source_id <> '' AND import_source_id = ? AND withdrawn = 0`);
      const manuallyWithdrawn = db.prepare(`SELECT 1 FROM knowledge_entries
        WHERE space_id = ? AND owner_bot_id = ? AND import_source_id <> '' AND import_source_id = ?
          AND withdrawn = 1 AND import_replaced = 0 AND import_key = ? LIMIT 1`);
      const legacy = db.prepare(`SELECT rowid FROM knowledge_entries
        WHERE space_id = ? AND owner_bot_id = ? AND import_key = ? AND withdrawn = 0
          AND import_source_id = '' AND library = 'bot' AND external = 0
          AND title = ? AND body = ? AND source = ?`);
      const adopt = db.prepare('UPDATE knowledge_entries SET import_key = ?, import_source_id = ? WHERE rowid = ?');
      const retire = db.prepare(`UPDATE knowledge_entries
        SET withdrawn = 1, status = 'draft', revision = revision + 1, updated_at = ?, import_replaced = 1
        WHERE rowid = ?`);
      const removeFts = db.prepare('DELETE FROM knowledge_fts WHERE entry_rowid = ?');
      const result = { entries: 0, unchanged: 0, updatedFiles: 0, retired: 0, protectedFiles: [] };
      let retrievalChanged = false;

      for (const group of sources) {
        const tracked = Boolean(foundSource.get(...owner, group.id));
        if (tracked && !group.complete) {
          result.protectedFiles.push(group.id);
          continue;
        }

        const keys = new Set(group.docs.map(doc => doc.importKey));
        const active = new Set();
        let fileChanged = false;
        for (const row of activeRows.all(...owner, group.id)) {
          if (keys.has(row.import_key)) {
            active.add(row.import_key);
            continue;
          }
          retire.run(ts, row.rowid);
          removeFts.run(row.rowid);
          result.retired++;
          fileChanged = true;
          retrievalChanged ||= row.status === 'published';
        }

        for (const doc of group.docs) {
          if (active.has(doc.importKey) || manuallyWithdrawn.get(...owner, group.id, doc.importKey)) {
            result.unchanged++;
            continue;
          }
          // Earlier imports stored only a display label. Adopt an exact match once;
          // a relative label alone cannot establish ownership of different content.
          const match = legacy.get(...owner, importKey(doc.source, doc.body), doc.title, doc.body, doc.source);
          if (match) {
            adopt.run(doc.importKey, group.id, match.rowid);
            result.unchanged++;
          } else {
            insert(resolved, { ...doc, importSourceId: group.id, library: 'bot', kind: 'knowledge',
              status: 'published', external: false, ts });
            result.entries++;
            fileChanged = true;
            retrievalChanged = true;
          }
          active.add(doc.importKey);
        }
        if (tracked && fileChanged) result.updatedFiles++;
      }
      if (retrievalChanged) {
        db.prepare(`INSERT INTO knowledge_import_revisions(space_id, bot_id, revision) VALUES(?, ?, 1)
          ON CONFLICT(space_id, bot_id) DO UPDATE SET revision = revision + 1`).run(...owner);
      }
      return result;
    });
  }

  function withdraw(scope, input) {
    const id = text(input.id, 'id', MAX_ID);
    const expectedRevision = revision(input.expectedRevision === undefined ? 0 : input.expectedRevision);
    const ts = timestamp();
    const { row, next } = runImmediateTransaction(db, () => {
      const existing = db.prepare(`SELECT rowid, * FROM knowledge_entries
        WHERE space_id = ? AND id = ? AND withdrawn = 0
          AND (library = 'shared' OR (library = 'bot' AND owner_bot_id = ?))`)
        .get(scope.spaceId, id, scope.botId);
      if (!existing) fail('NOT_FOUND', 'Entry not found.');
      if (existing.revision !== expectedRevision) conflict(existing.revision);
      const nextRev = existing.revision + 1;
      db.prepare(`UPDATE knowledge_entries SET withdrawn = 1, status = 'draft', revision = ?, updated_at = ?
        WHERE rowid = ?`).run(nextRev, ts, existing.rowid);
      db.prepare('DELETE FROM knowledge_fts WHERE entry_rowid = ?').run(existing.rowid);
      return { row: existing, next: nextRev };
    });
    const updated = { ...row, status: 'draft', revision: next };
    const readable = wikiView(scope, updated, { editor: true });
    return { entry: readable ? entryView(readable) : { id, status: 'draft', revision: next, wikiBlocked: true } };
  }

  function styleSave(scope, input) {
    const value = text(input.value, 'value', MAX_STYLE, true);
    const expectedRevision = revision(input.expectedRevision === undefined ? 0 : input.expectedRevision);
    guardSecrets(value);
    const ts = timestamp();
    const next = runImmediateTransaction(db, () => {
      const current = readStyle(scope);
      if (current.revision !== expectedRevision) conflict(current.revision);
      const nextRev = current.revision + 1;
      db.prepare(`INSERT INTO knowledge_styles(space_id, bot_id, value, revision, updated_at)
        VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(space_id, bot_id) DO UPDATE SET value = excluded.value, revision = excluded.revision,
          updated_at = excluded.updated_at`).run(scope.spaceId, scope.botId, value, nextRev, ts);
      return nextRev;
    });
    return { style: { value, revision: next } };
  }

  function command(scope, input) {
    assertOpen();
    const resolved = scopeOf(scope);
    const payload = object(input, 'input');
    switch (payload.action) {
      case 'list': return list(resolved, payload);
      case 'wiki-targets': return wikiTargets(resolved, payload);
      case 'wiki-open': return wikiOpen(resolved, payload);
      case 'save': return save(resolved, payload);
      case 'withdraw': return withdraw(resolved, payload);
      case 'style-save': return styleSave(resolved, payload);
      default: fail('INVALID_ARGUMENT', 'Unknown action.');
    }
  }

  function context(scope, options) {
    assertOpen();
    const resolved = scopeOf(scope);
    const input = options === undefined ? {} : object(options, 'options');
    const query = input.query === undefined ? '' : text(input.query, 'query', MAX_QUERY, true);
    const external = input.external === undefined ? false : boolean(input.external, 'external');
    const rows = searchRows(resolved, {
      query,
      publishedOnly: true,
      externalOnly: external,
      importedOnly: input.importedOnly === true,
      excludeImported: input.excludeImported === true,
      limit: CANDIDATE_LIMIT,
      preferScripts: true,
    });
    return readableRows(resolved, rows, query, { external }).map(row => ({
      ...contextView(row), ...(row.wikiReferences ? { wikiReferences: row.wikiReferences } : {}),
    }));
  }
  function isCurrentContext(scope, references, { external = false, styleRevision } = {}) {
    assertOpen();
    const resolved = scopeOf(scope);
    if (styleRevision !== undefined && readStyle(resolved).revision !== styleRevision) return false;
    if (!Array.isArray(references) || references.length > CONTEXT_LIMIT) return false;
    const base = scopeClause(resolved, { publishedOnly: true, externalOnly: external });
    const current = db.prepare(`SELECT e.* FROM knowledge_entries e WHERE ${base.sql} AND e.id=?`);
    return references.every(ref => {
      if (typeof ref?.id !== 'string') return false;
      const row = wikiView(resolved, current.get(...base.params, ref.id), { external });
      return Boolean(row && row.revision === ref.revision && (!ref.wikiReferences ||
        JSON.stringify(ref.wikiReferences) === JSON.stringify(row.wikiReferences)));
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  return { command, context, wikiRead, appendReflectionEvidence, importDocuments, importSources, importRevision, isCurrentContext, close };
}

module.exports = { createBotKnowledge };
