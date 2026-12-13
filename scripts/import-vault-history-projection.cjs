'use strict';

// Run against an offline Bot Studio vault (or a verified offline copy).
// This sidecar is for the read-only history view, separate from live transcripts.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { parseArgs } = require('node:util');
const { redactSecrets } = require('../src/agent-memory-migration');
const { sha } = require('../src/unified-provenance');

const SIDECAR = 'imported-history-v1.sqlite';
const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024;
const SCHEMA_VERSION = 2;
const owned = stat => typeof process.getuid !== 'function' || Number(stat.uid) === process.getuid();
const digest = data => createHash('sha256').update(data).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };

function statIfPresent(file, options) {
  try { return fs.lstatSync(file, options); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function requireDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !owned(stat) || (stat.mode & 0o022) ||
      fs.realpathSync(dir) !== dir) fail('HISTORY_UNSAFE_PATH');
}

function readOwned(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !owned(before) ||
        before.size > BigInt(maxBytes)) fail('HISTORY_UNSAFE_INPUT');
    const data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (BigInt(data.length) !== before.size || after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs || after.size !== before.size) fail('HISTORY_INPUT_CHANGED');
    return data;
  } finally { fs.closeSync(fd); }
}

function parseJson(data, code) {
  try { return JSON.parse(data); }
  catch { fail(code); }
}

function checkOfflineDatabase(file, { optional = false, allowPublishingLink = false } = {}) {
  const stat = statIfPresent(file, { bigint: true });
  if (['-wal', '-shm', '-journal'].some(suffix => statIfPresent(file + suffix))) {
    fail('HISTORY_DATABASE_NOT_OFFLINE');
  }
  if (!stat && optional) return null;
  if (!stat?.isFile() || stat.nlink < 1n || stat.nlink > (allowPublishingLink ? 2n : 1n) ||
      !owned(stat) || (stat.mode & 0o077n)) fail('HISTORY_UNSAFE_DATABASE');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function openOfflineDatabase(file) {
  const uri = pathToFileURL(file);
  uri.searchParams.set('immutable', '1');
  // SQLite must not create WAL or shared-memory files in the original vault.
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function matchingThreads(file, vaultId) {
  const db = openOfflineDatabase(file);
  const threads = new Map();
  try {
    for (const row of db.prepare("SELECT id, body FROM entities WHERE space_id='personal' AND type='Thread'").iterate()) {
      const thread = parseJson(row.body, 'HISTORY_WORKSPACE_INVALID');
      const imported = thread?.importedSession;
      if (thread?.deletedAt || thread?.archivedAt || thread?.revokedAt || imported?.schema !== 'botstudio.local-vault-session/1') continue;
      const sourceId = imported.sourceConversationId;
      if (!isId(sourceId)) fail('HISTORY_WORKSPACE_INVALID');
      const expectedId = 'thread_' + sha(['owner-vault-import-v1', vaultId, sourceId]).slice(0, 40);
      if (row.id !== expectedId) continue;
      if (thread.id !== row.id || thread.botRef?.type !== 'BotInstanceRef' || !thread.botRef.id ||
          thread.messageSourceRef?.sourceType !== 'unified-thread' || thread.messageSourceRef.storeId !== 'personal' ||
          thread.messageSourceRef.nativeId !== row.id) fail('HISTORY_WORKSPACE_INVALID');
      threads.set(sourceId, row.id);
    }
  } finally { db.close(); }
  return threads;
}

function timestamp(value) {
  const millis = typeof value === 'number' ? value : typeof value === 'string' && value.length < 60 ? Date.parse(value) : NaN;
  return Number.isFinite(millis) && Math.abs(millis) <= 8640000000000000 ? new Date(millis).toISOString() : null;
}

function nativeIdentity(value) {
  return typeof value === 'string' && value.trim() && value.length <= 1024 && !/[\0\r\n]/.test(value) ? value : null;
}

function project(source, threads, snapshot, accept) {
  const seen = new Set();
  const stats = {
    threadCount: threads.size, matchedThreadCount: 0, projectedThreadCount: 0, partialThreadCount: 0,
    indexOnlyThreadCount: threads.size, itemCount: 0, truncatedItemCount: 0, skippedItemCount: 0, redactions: 0
  };
  for (let start = 0; start < source.length;) {
    let end = source.indexOf(10, start);
    if (end < 0) end = source.length;
    const line = source.toString('utf8', start, end);
    start = end + 1;
    if (!line.trim()) continue;
    const row = parseJson(line, 'HISTORY_PROJECTION_INVALID');
    if (!isId(row?.sessionId)) fail('HISTORY_PROJECTION_INVALID');
    const threadId = threads.get(row.sessionId);
    if (!threadId) continue;
    if (seen.has(row.sessionId)) fail('HISTORY_PROJECTION_DUPLICATE');
    seen.add(row.sessionId);
    if (!['projected', 'partial'].includes(row.coverage) || !Array.isArray(row.messages)) {
      fail('HISTORY_PROJECTION_INVALID');
    }

    let coverage = row.coverage;
    const items = [];
    const occurrences = new Map();
    for (const item of row.messages) {
      if (!['user', 'assistant'].includes(item?.role) || typeof item.text !== 'string' || !item.text.trim()) {
        stats.skippedItemCount++;
        coverage = 'partial';
        continue;
      }
      const scrubbed = redactSecrets(item.text);
      const text = scrubbed.text.replaceAll('\0', '\uFFFD').toWellFormed();
      const bytes = Buffer.from(text);
      const clipped = bytes.length > MAX_BODY_BYTES;
      const truncated = item.truncated === true || clipped;
      if (truncated) {
        stats.truncatedItemCount++;
        coverage = 'partial';
      }
      stats.redactions += scrubbed.hits;
      // Streaming decode drops any character split by the byte limit.
      const body = clipped
        ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, MAX_BODY_BYTES), { stream: true })
        : text;
      const time = timestamp(item.time);
      const nativeMessage = nativeIdentity(item.nativeMessageId) || nativeIdentity(item.sourceMessageId);
      const nativeTurn = nativeIdentity(item.nativeTurnId) || nativeIdentity(item.sourceTurnId);
      const identity = nativeMessage ? sha(['native', nativeTurn, nativeMessage]) : sha(['content', item.role, time, text]);
      const occurrence = (occurrences.get(identity) || 0) + 1;
      occurrences.set(identity, occurrence);
      const messageId = 'vault-history-' + sha(['vault-history-message/1', threadId, identity, occurrence]).slice(0, 40);
      items.push([item.role, body, time, Number(truncated), messageId]);
    }
    if (!items.length) continue;
    stats.indexOnlyThreadCount--;
    stats[coverage === 'projected' ? 'projectedThreadCount' : 'partialThreadCount']++;
    stats.itemCount += items.length;
    accept(threadId, row.sessionId, snapshot, coverage, items);
  }
  stats.matchedThreadCount = seen.size;
  return stats;
}

function compareSidecar(db, projectRows, version, checkIndex = true) {
  if (checkIndex && db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('HISTORY_EXISTING_CONFLICT');
  const thread = db.prepare('SELECT source_conversation_id, snapshot, coverage, item_count FROM history_threads WHERE thread_id=?');
  const durable = version === SCHEMA_VERSION;
  const items = db.prepare(`SELECT position, role, body, timestamp, truncated, ${durable ? 'message_id' : 'NULL AS message_id'}
    FROM history_items WHERE thread_id=? ORDER BY position`);
  const stats = projectRows((id, sourceId, snapshot, coverage, expectedItems) => {
    const existing = thread.get(id);
    if (existing?.source_conversation_id !== sourceId || existing.snapshot !== snapshot ||
        existing.coverage !== coverage || existing.item_count !== expectedItems.length) fail('HISTORY_EXISTING_CONFLICT');
    const actual = items.all(id);
    if (actual.length !== expectedItems.length) fail('HISTORY_EXISTING_CONFLICT');
    for (const [index, { position, role, body, timestamp, truncated, message_id }] of actual.entries()) {
      const [expectedRole, expectedBody, expectedTime, expectedTruncated, expectedMessageId] = expectedItems[index];
      if (position !== index || role !== expectedRole || body !== expectedBody ||
          timestamp !== expectedTime || truncated !== expectedTruncated ||
          (durable && message_id !== expectedMessageId)) fail('HISTORY_EXISTING_CONFLICT');
    }
  });
  if (db.prepare('SELECT count(*) AS n FROM history_threads').get().n !== stats.projectedThreadCount + stats.partialThreadCount ||
      db.prepare('SELECT count(*) AS n FROM history_items').get().n !== stats.itemCount) fail('HISTORY_EXISTING_CONFLICT');
  if (durable && checkIndex && db.prepare('SELECT count(*) AS n FROM history_fts_docsize').get().n !== stats.itemCount) {
    fail('HISTORY_EXISTING_CONFLICT');
  }
  return stats;
}

function writeStage(file, projectRows, publication = null, repair = null) {
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      PRAGMA user_version=${SCHEMA_VERSION};
      CREATE TABLE history_threads (
        thread_id TEXT PRIMARY KEY,
        source_conversation_id TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        coverage TEXT NOT NULL,
        item_count INTEGER NOT NULL
      );
      CREATE TABLE history_items (
        thread_id TEXT NOT NULL REFERENCES history_threads(thread_id),
        position INTEGER NOT NULL,
        role TEXT NOT NULL,
        body TEXT NOT NULL,
        timestamp TEXT,
        truncated INTEGER NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY (thread_id, position)
      );
      CREATE VIRTUAL TABLE history_fts USING fts5(body, content='history_items', tokenize='trigram case_sensitive 1');`);
    if (repair) {
      db.exec('CREATE TABLE history_index_rebuild (previous_sha TEXT NOT NULL, readable_sha TEXT NOT NULL)');
      db.prepare('INSERT INTO history_index_rebuild VALUES (?,?)').run(repair.previous, repair.readable);
    }
    if (publication) {
      db.exec('CREATE TABLE history_publication (vault_id TEXT NOT NULL, source_sha TEXT NOT NULL, authorization_sha TEXT NOT NULL)');
      db.prepare('INSERT INTO history_publication VALUES (?,?,?)').run(publication.vaultId, publication.sourceSha256, publication.authorizationSha256);
    }
    const thread = db.prepare('INSERT INTO history_threads VALUES (?,?,?,?,?)');
    const item = db.prepare('INSERT INTO history_items VALUES (?,?,?,?,?,?,?)');
    const stats = projectRows((id, sourceId, snapshot, coverage, items) => {
      thread.run(id, sourceId, snapshot, coverage, items.length);
      for (const [position, fields] of items.entries()) item.run(id, position, ...fields);
    });
    db.exec(`INSERT INTO history_fts(history_fts) VALUES ('rebuild');
      INSERT INTO history_fts(history_fts, rank) VALUES ('integrity-check', 1);
      COMMIT;`);
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('HISTORY_STAGE_INVALID');
    return stats;
  } finally { db.close(); }
}

function syncPath(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function completePublication(dir, output, apply) {
  const published = fs.lstatSync(output, { bigint: true });
  if (published.nlink === 1n) return true;
  // A stopped publisher can leave the same inode under its private stage name.
  // Remove only a verified staging link to the already checked database.
  for (const entry of fs.readdirSync(dir)) {
    if (!/^\.imported-history-[A-Za-z0-9]{6}$/.test(entry)) continue;
    const stage = path.join(dir, entry);
    const folder = statIfPresent(stage);
    if (!folder?.isDirectory() || !owned(folder) || (folder.mode & 0o077)) continue;
    const file = path.join(stage, SIDECAR);
    const link = statIfPresent(file, { bigint: true });
    if (link?.dev !== published.dev || link.ino !== published.ino) continue;
    if (!apply) return false;
    unlinkIfPresent(file);
    try { fs.rmdirSync(stage); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
    break;
  }
  if (fs.lstatSync(output).nlink !== 1) fail('HISTORY_EXISTING_CONFLICT');
  if (apply) syncPath(dir);
  return true;
}

function checkStandalone(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(20);
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        header[18] !== 1 || header[19] !== 1) fail('HISTORY_EXISTING_CONFLICT');
  } finally { fs.closeSync(fd); }
}

function migrate({ profile, projection, sha256, apply = false }) {
  for (const file of [profile, projection]) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) fail('HISTORY_ARGUMENTS');
  }
  if (!isDigest(sha256)) fail('HISTORY_ARGUMENTS');
  const dir = path.join(profile, 'unified-workspace');
  requireDirectory(profile);
  requireDirectory(dir);
  const receipt = parseJson(readOwned(path.join(profile, 'vault-import-receipt.json'), 64 * 1024), 'HISTORY_RECEIPT_INVALID');
  if (receipt?.schema !== 'botstudio.local-vault-import/1' || receipt.productReadback !== true ||
      !isId(receipt.vaultId) || receipt.transcriptSha256 !== sha256) fail('HISTORY_RECEIPT_MISMATCH');
  const source = readOwned(projection, MAX_SOURCE_BYTES);
  if (digest(source) !== sha256) fail('HISTORY_PROJECTION_DIGEST_MISMATCH');

  const workspace = path.join(dir, 'workspace.db');
  const base = checkOfflineDatabase(workspace);
  const threads = matchingThreads(workspace, receipt.vaultId);
  const legacySnapshot = sha([SIDECAR, MAX_BODY_BYTES, sha256]);
  const snapshot = sha([SIDECAR, SCHEMA_VERSION, MAX_BODY_BYTES, sha256]);
  const projectRows = (accept, version = SCHEMA_VERSION) => project(source, threads, version === 1 ? legacySnapshot : snapshot, accept);
  const output = path.join(dir, SIDECAR);
  const ensureWorkspaceUnchanged = () => {
    if (checkOfflineDatabase(workspace) !== base) fail('HISTORY_WORKSPACE_CHANGED');
  };
  const receiptFor = (stats, unchanged) => ({ ok: true, dryRun: !apply, unchanged, ...stats });
  function checkExisting() {
    const existing = checkOfflineDatabase(output, { optional: true, allowPublishingLink: true });
    if (!existing) return null;
    checkStandalone(output);
    const db = openOfflineDatabase(output);
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (![1, SCHEMA_VERSION].includes(version)) fail('HISTORY_EXISTING_CONFLICT');
      inspectReadable(db, receipt);
      const stats = compareSidecar(db, accept => projectRows(accept, version), version);
      ensureWorkspaceUnchanged();
      const published = completePublication(dir, output, apply);
      return { version, stats, published, signature: checkOfflineDatabase(output, { allowPublishingLink: true }) };
    } finally { db.close(); }
  }
  const existing = checkExisting();
  if (existing?.version === SCHEMA_VERSION) return receiptFor(existing.stats, existing.published);
  if (!apply) {
    const stats = projectRows(() => {});
    ensureWorkspaceUnchanged();
    return receiptFor(stats, stats.itemCount === 0);
  }

  const stage = fs.mkdtempSync(path.join(dir, '.imported-history-'));
  try {
    const file = path.join(stage, SIDECAR);
    const stats = writeStage(file, projectRows);
    if (stats.itemCount) syncPath(file);
    ensureWorkspaceUnchanged();
    if (!stats.itemCount) return receiptFor(stats, true);
    if (existing) {
      if (checkOfflineDatabase(output) !== existing.signature) {
        const current = checkExisting();
        if (current?.version === SCHEMA_VERSION) return receiptFor(current.stats, current.published);
        fail('HISTORY_EXISTING_CONFLICT');
      }
      // Rebuild a verified legacy snapshot from the same receipt, then replace
      // the sidecar atomically. Either schema is readable across interruption.
      fs.renameSync(file, output);
    } else {
      try { fs.linkSync(file, output); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const current = checkExisting();
        if (current?.version === SCHEMA_VERSION) return receiptFor(current.stats, current.published);
        fail('HISTORY_EXISTING_CONFLICT');
      }
      unlinkIfPresent(file);
    }
    syncPath(dir);
    return receiptFor(stats, false);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// The gate is a zero-byte, owner-only lock inode. SQLite holds a kernel lock
// while the process is alive, including during the final compare and rename.
// It is never unlinked (a second inode would split competing writers).
function withWriter(profile, run) {
  requireDirectory(profile);
  const lock = path.join(profile, '.vault-history-writer.lock');
  try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  checkOfflineDatabase(lock);
  if (fs.lstatSync(lock).size) fail('HISTORY_UNSAFE_DATABASE');
  const db = new DatabaseSync(lock);
  try {
    try { db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE'); }
    catch { fail('HISTORY_MAINTENANCE_BUSY'); }
    return run();
  } finally { db.close(); }
}

function fileDigest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256'), block = Buffer.alloc(128 * 1024);
    for (let count; (count = fs.readSync(fd, block, 0, block.length, null)) > 0;) hash.update(block.subarray(0, count));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

const knownTables = new Set(['history_threads', 'history_items', 'history_publication', 'history_index_rebuild', 'history_fts', 'history_fts_data',
  'history_fts_idx', 'history_fts_docsize', 'history_fts_config']);

// Bind the whole readable corpus independently of FTS pages or file layout.
// Legacy empty sidecars lack a global publisher identity and cannot be adopted.
function inspectReadable(db, receipt, accept = () => {}) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (![1, SCHEMA_VERSION].includes(version)) fail('HISTORY_EXISTING_CONFLICT');
  const objects = db.prepare("SELECT type,name,sql,tbl_name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  if (objects.some(row => row.type !== 'table' || !knownTables.has(row.name))) fail('HISTORY_EXISTING_CONFLICT');
  const tables = new Set(objects.filter(row => row.sql && /^CREATE TABLE\s/i.test(row.sql)).map(row => row.name));
  if (!tables.has('history_threads') || !tables.has('history_items') || (objects.some(row => row.name === 'history_publication') &&
      !tables.has('history_publication'))) fail('HISTORY_EXISTING_CONFLICT');
  const requiredColumns = {
    history_threads: 'thread_id source_conversation_id snapshot coverage item_count',
    history_items: 'thread_id position role body timestamp truncated' + (version === 2 ? ' message_id' : ''),
    history_publication: 'vault_id source_sha authorization_sha', history_index_rebuild: 'previous_sha readable_sha',
    history_fts_data: 'id block', history_fts_idx: 'segid term pgno', history_fts_docsize: 'id sz', history_fts_config: 'k v'
  };
  for (const t of tables) {
    if (!requiredColumns[t] || db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid').all(t).map(row => row.name).join(' ') !== requiredColumns[t]) fail('HISTORY_EXISTING_CONFLICT');
  }
  const repair = tables.has('history_index_rebuild') ? db.prepare('SELECT * FROM history_index_rebuild LIMIT 2').all() : [];
  if (tables.has('history_index_rebuild') && (repair.length !== 1 || !isDigest(repair[0].previous_sha) || !isDigest(repair[0].readable_sha))) fail('HISTORY_EXISTING_CONFLICT');
  const fts = objects.find(row => row.name === 'history_fts');
  if (objects.some(row => row.name !== 'history_fts' && !tables.has(row.name)) ||
      (fts && !/^CREATE VIRTUAL TABLE history_fts USING fts5\(body,\s*content='history_items',\s*tokenize='trigram case_sensitive 1'\)$/i.test(fts.sql))) fail('HISTORY_EXISTING_CONFLICT');
  const publication = tables.has('history_publication') ? db.prepare('SELECT * FROM history_publication LIMIT 2').all() : [];
  if (tables.has('history_publication') && (publication.length !== 1 || publication[0].vault_id !== receipt.vaultId ||
      !isDigest(publication[0].source_sha) || !isDigest(publication[0].authorization_sha))) fail('HISTORY_EXISTING_CONFLICT');
  const sourceSha256 = publication[0]?.source_sha ?? receipt.transcriptSha256;
  const snapshot = sha(version === 1 ? [SIDECAR, MAX_BODY_BYTES, sourceSha256] : [SIDECAR, version, MAX_BODY_BYTES, sourceSha256]);
  const hash = createHash('sha256'), record = value => hash.update(JSON.stringify(value) + '\n');
  record(['vault-readable/1', receipt.vaultId, sourceSha256, version]);
  let threadCount = 0, itemCount = 0;
  const rows = db.prepare(`SELECT position,role,body,timestamp,truncated,${version === 2 ? 'message_id' : 'NULL AS message_id'}
    FROM history_items WHERE thread_id=? ORDER BY position`);
  for (const h of db.prepare('SELECT thread_id,source_conversation_id,snapshot,coverage,item_count FROM history_threads ORDER BY thread_id').iterate()) {
    const id = h.thread_id, sourceId = h.source_conversation_id;
    if (!isId(sourceId) || id !== 'thread_' + sha(['owner-vault-import-v1', receipt.vaultId, sourceId]).slice(0, 40) ||
        h.snapshot !== snapshot || !['projected', 'partial'].includes(h.coverage) || !Number.isSafeInteger(h.item_count) || h.item_count < 1) fail('HISTORY_EXISTING_CONFLICT');
    record([id, sourceId, snapshot, h.coverage, h.item_count]);
    const items = [];
    for (const row of rows.iterate(id)) {
      if (row.position !== items.length || !['user', 'assistant'].includes(row.role) || typeof row.body !== 'string' ||
          Buffer.byteLength(row.body) > MAX_BODY_BYTES || (row.timestamp !== null && timestamp(row.timestamp) !== row.timestamp) ||
          ![0, 1].includes(row.truncated) || (version === 2 && !/^vault-history-[a-f0-9]{40}$/.test(row.message_id))) fail('HISTORY_EXISTING_CONFLICT');
      const item = [row.role, row.body, row.timestamp, row.truncated, row.message_id];
      items.push(item); record(item);
    }
    if (items.length !== h.item_count) fail('HISTORY_EXISTING_CONFLICT');
    accept(id, sourceId, snapshot, h.coverage, items);
    itemCount += items.length; threadCount++;
  }
  if ((!threadCount && !publication.length) || db.prepare('SELECT count(*) AS n FROM history_items').get().n !== itemCount) fail('HISTORY_EXISTING_CONFLICT');
  return { version, vaultId: receipt.vaultId, sourceSha256, snapshot, readableSha256: hash.digest('hex'),
    authorizationSha256: publication[0]?.authorization_sha || null, repair: repair[0] ? { previous: repair[0].previous_sha, readable: repair[0].readable_sha } : null,
    threadCount, itemCount };
}

function maintain(values) {
  const { profile, projection, sha256, apply = false, inspect, 'refresh-receipt': manifestFile,
    'receipt-sha256': manifestSha, 'rebuild-index': rebuild, 'expected-sidecar-sha256': expectedFile,
    'expected-readable-sha256': expectedReadable } = values;
  const normalized = file => typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file;
  if (!normalized(profile) || [!!inspect, !!manifestFile, !!rebuild].filter(Boolean).length !== 1 ||
      (inspect && (apply || projection || sha256 || manifestSha || expectedFile || expectedReadable)) ||
      (rebuild && (!isDigest(expectedFile) || !isDigest(expectedReadable) || projection || sha256 || manifestSha)) ||
      (manifestFile && (!normalized(manifestFile) || !normalized(projection) || !isDigest(sha256) || !isDigest(manifestSha) ||
        expectedFile || expectedReadable))) fail('HISTORY_ARGUMENTS');
  const dir = path.join(profile, 'unified-workspace'), output = path.join(dir, SIDECAR);
  requireDirectory(profile); requireDirectory(dir);
  const receiptFile = path.join(profile, 'vault-import-receipt.json'), receiptBytes = readOwned(receiptFile, 64 * 1024);
  const receipt = parseJson(receiptBytes, 'HISTORY_RECEIPT_INVALID'), importReceiptSha256 = digest(receiptBytes);
  if (receipt?.schema !== 'botstudio.local-vault-import/1' || receipt.productReadback !== true || !isId(receipt.vaultId) ||
      !isDigest(receipt.transcriptSha256)) fail('HISTORY_RECEIPT_MISMATCH');
  const workspace = path.join(dir, 'workspace.db'), workspaceBefore = checkOfflineDatabase(workspace);
  const before = checkOfflineDatabase(output);
  checkStandalone(output);
  const sidecarSha256 = fileDigest(output);
  const db = openOfflineDatabase(output);
  let stage;
  try {
    const info = inspectReadable(db, receipt);
    const checkCurrent = () => {
      if (before !== checkOfflineDatabase(output) || workspaceBefore !== checkOfflineDatabase(workspace) ||
          digest(readOwned(receiptFile, 64 * 1024)) !== importReceiptSha256) fail('HISTORY_SNAPSHOT_CHANGED');
    };
    checkCurrent();
    if (inspect) return { ok: true, importReceiptSha256, sidecarSha256, ...info };
    const threads = matchingThreads(workspace, receipt.vaultId);
    let projectRows, publication, replay = false, repairReplay = false;
    if (manifestFile) {
      const stat = fs.lstatSync(manifestFile);
      if ((stat.mode & 0o077) || !stat.isFile() || !owned(stat)) fail('HISTORY_UNSAFE_INPUT');
      const manifestBytes = readOwned(manifestFile, 64 * 1024);
      if (digest(manifestBytes) !== manifestSha) fail('HISTORY_RECEIPT_MISMATCH');
      const m = parseJson(manifestBytes, 'HISTORY_RECEIPT_INVALID');
      if (m.schema !== 'botstudio.vault-history-refresh/1' || m.complete !== true || m.vaultId !== receipt.vaultId ||
          m.importReceiptSha256 !== importReceiptSha256 || m.projectionSha256 !== sha256 ||
          !isDigest(m.previousSidecarSha256) || !isDigest(m.previousReadableSha256)) fail('HISTORY_RECEIPT_MISMATCH');
      replay = info.authorizationSha256 === manifestSha && info.sourceSha256 === sha256;
      if (!replay && (sidecarSha256 !== m.previousSidecarSha256 || info.readableSha256 !== m.previousReadableSha256)) fail('HISTORY_SNAPSHOT_CHANGED');
      const source = readOwned(projection, MAX_SOURCE_BYTES);
      if (digest(source) !== sha256) fail('HISTORY_PROJECTION_DIGEST_MISMATCH');
      const snapshot = sha([SIDECAR, SCHEMA_VERSION, MAX_BODY_BYTES, sha256]);
      projectRows = accept => project(source, threads, snapshot, accept);
      if (replay) compareSidecar(db, projectRows, SCHEMA_VERSION, false);
      publication = { vaultId: receipt.vaultId, sourceSha256: sha256, authorizationSha256: manifestSha };
    } else {
      repairReplay = info.repair?.previous === expectedFile && info.repair?.readable === expectedReadable;
      if (info.version !== 2 || info.readableSha256 !== expectedReadable || (sidecarSha256 !== expectedFile && !repairReplay)) fail('HISTORY_SNAPSHOT_CHANGED');
      if (info.authorizationSha256) publication = { vaultId: info.vaultId, sourceSha256: info.sourceSha256, authorizationSha256: info.authorizationSha256 };
      projectRows = accept => {
        const readback = inspectReadable(db, receipt, (id, sourceId, snapshot, coverage, items) => {
          if (threads.get(sourceId) !== id) fail('HISTORY_WORKSPACE_CHANGED');
          accept(id, sourceId, snapshot, coverage, items);
        });
        return { threadCount: readback.threadCount, itemCount: readback.itemCount };
      };
    }
    // The FTS5 full integrity command requires a writable connection even when
    // healthy. Check a private copy. Never issue it in the published database.
    if (rebuild || replay) {
      stage = fs.mkdtempSync(path.join(dir, '.imported-history-'));
      const copy = path.join(stage, 'check.sqlite');
      fs.copyFileSync(output, copy, fs.constants.COPYFILE_EXCL); fs.chmodSync(copy, 0o600);
      const probe = new DatabaseSync(copy);
      let healthy = false;
      try {
        probe.exec("PRAGMA trusted_schema=OFF; INSERT INTO history_fts(history_fts,rank) VALUES ('integrity-check',1)");
        healthy = probe.prepare('PRAGMA quick_check').get().quick_check === 'ok';
      } catch { /* A damaged derived index can be rebuilt from the verified rows. */ }
      finally { probe.close(); }
      if (healthy) {
        const stats = replay ? compareSidecar(db, projectRows, 2) : projectRows(() => {});
        checkCurrent();
        return { ok: true, dryRun: !apply, unchanged: true, ...stats };
      }
    }
    if (repairReplay && sidecarSha256 !== expectedFile) fail('HISTORY_SNAPSHOT_CHANGED');
    if (!apply) {
      const stats = projectRows(() => {}); checkCurrent();
      return { ok: true, dryRun: true, unchanged: false, ...stats };
    }
    stage ??= fs.mkdtempSync(path.join(dir, '.imported-history-'));
    const file = path.join(stage, SIDECAR), stats = writeStage(file, projectRows, publication, rebuild ? { previous: sidecarSha256, readable: expectedReadable } : null);
    syncPath(file); checkCurrent();
    fs.renameSync(file, output); syncPath(dir);
    return { ok: true, dryRun: false, unchanged: false, ...stats };
  } finally { db.close(); if (stage) fs.rmSync(stage, { recursive: true, force: true }); }
}

const usage = `Offline imported Vault history maintenance

  --profile DIR --projection FILE --sha256 HASH [--apply]
    Import or upgrade using the original vault-import-receipt.json.
  --profile DIR --inspect
    Freeze the original import receipt hash, exact sidecar file hash and readable-row hash.
  --profile DIR --projection FILE --sha256 HASH --refresh-receipt OWNER_JSON --receipt-sha256 HASH [--apply]
    Publish a complete replacement. Missing messages/threads and an empty input remove old search results.
    The private (0600) receipt is owner-authored JSON with schema botstudio.vault-history-refresh/1,
    complete:true, vaultId, importReceiptSha256, previousSidecarSha256, previousReadableSha256, projectionSha256.
    Freeze the previous hashes before authorizing the replacement; hashes are lowercase SHA-256 hex.
  --profile DIR --rebuild-index --expected-sidecar-sha256 HASH --expected-readable-sha256 HASH [--apply]
    Supply the current damaged file hash and the independently frozen healthy readable-row hash.
    Restore the derived v2 search terms from the verified local readable rows; no source JSONL is required.

Use absolute paths. Close the vault before maintenance. Without --apply the published sidecar is preserved.
`;

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: {
      help: { type: 'boolean' }, profile: { type: 'string' }, projection: { type: 'string' }, sha256: { type: 'string' },
      inspect: { type: 'boolean' }, 'refresh-receipt': { type: 'string' }, 'receipt-sha256': { type: 'string' },
      'rebuild-index': { type: 'boolean' }, 'expected-sidecar-sha256': { type: 'string' }, 'expected-readable-sha256': { type: 'string' },
      apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }
    } });
    if (values.help && Object.keys(values).length === 1) { process.stdout.write(usage); process.exit(0); }
    if (values.help || (values.apply && values['dry-run'])) fail('HISTORY_ARGUMENTS');
    if (typeof values.profile !== 'string' || !path.isAbsolute(values.profile) || path.normalize(values.profile) !== values.profile) fail('HISTORY_ARGUMENTS');
    const maintenance = Object.keys(values).some(key => !['profile','projection','sha256','apply','dry-run'].includes(key));
    const run = () => maintenance ? maintain(values) : migrate(values);
    console.log(JSON.stringify(values.apply ? withWriter(values.profile, run) : run()));
  } catch (error) {
    const code = /^HISTORY_[A-Z_]+$/.test(error.code) ? error.code : 'HISTORY_IMPORT_FAILED';
    console.error(JSON.stringify({ ok: false, code }));
    process.exitCode = 1;
  }
}
