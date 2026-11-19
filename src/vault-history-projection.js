'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const HISTORY_FILE = 'imported-history-v1.sqlite';
const PAGE_SIZE = 24;
const ITEM_BYTES = 16 * 1024;
const MESSAGE_ID = /^vault-history-[a-f0-9]{40}$/;
const CURSOR = /^(n?)([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/;
const cursorKey = randomBytes(32);
const sqliteHeader = Buffer.from('SQLite format 3\0');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const unsafe = () => fail('UW_IMPORTED_HISTORY_UNSAFE_FILE', '导入历史文件或目录的所有权或状态无效');
const invalid = () => fail('UW_IMPORTED_HISTORY_INVALID_PROJECTION', '导入历史索引不完整或格式无效');
const changed = () => fail('UW_IMPORTED_HISTORY_CHANGED', '导入历史已更新，请重新加载');
const anchorMissing = () => fail('UW_IMPORTED_HISTORY_ANCHOR_MISSING', '这条导入历史消息已不可定位');
const unavailable = { available: false, totalItems: 0, coverage: null, nextCursor: null };
const noSearchIndex = { available: false, hasMore: false };
const isMessageId = value => typeof value === 'string' && value.length === 54 && MESSAGE_ID.test(value);

function statIfPresent(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function sameFile(first, second) {
  return second && ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => first[key] === second[key]);
}

function inspectProjection(dir, file) {
  const owner = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;
  for (const directory of [path.dirname(dir), dir]) {
    const stat = statIfPresent(directory);
    if (!stat) return null;
    if (!stat.isDirectory() || (owner !== null && stat.uid !== owner) || (stat.mode & 0o022n) ||
        fs.realpathSync(directory) !== directory) unsafe();
  }
  const stat = statIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || (owner !== null && stat.uid !== owner) || (stat.mode & 0o077n)) unsafe();
  if (['-wal', '-shm', '-journal'].some(suffix => statIfPresent(file + suffix))) unsafe();
  return stat;
}

function verifyStandalone(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameFile(stat, fs.fstatSync(fd, { bigint: true }))) changed();
    const header = Buffer.alloc(20);
    // The publisher atomically places a finished DELETE-journal database.
    // A published WAL-mode database may have unread committed rows elsewhere.
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, 16).equals(sqliteHeader) || header[18] !== 1 || header[19] !== 1) invalid();
  } finally { fs.closeSync(fd); }
}

function pageCursor(identity, boundary, direction = '') {
  const signature = createHmac('sha256', cursorKey).update(JSON.stringify([...identity, direction, boundary])).digest('base64url');
  return direction + boundary + '.' + signature;
}

function pageRange(cursor, identity, totalItems, anchorPosition) {
  if (anchorPosition != null) {
    const start = Math.max(0, Math.min(anchorPosition - Math.floor(PAGE_SIZE / 2), totalItems - PAGE_SIZE));
    return [start, Math.min(totalItems, start + PAGE_SIZE)];
  }
  if (cursor == null) return [Math.max(0, totalItems - PAGE_SIZE), totalItems];
  const match = CURSOR.exec(cursor);
  const direction = match?.[1];
  const boundary = Number(match?.[2]);
  if (match?.[0] !== cursor || !Number.isSafeInteger(boundary) || boundary >= totalItems ||
      !timingSafeEqual(Buffer.from(cursor), Buffer.from(pageCursor(identity, boundary, direction)))) {
    fail('UW_IMPORTED_HISTORY_STALE_CURSOR', '此导入历史分页已失效，请重新加载');
  }
  return direction === 'n' ? [boundary, Math.min(totalItems, boundary + PAGE_SIZE)] : [Math.max(0, boundary - PAGE_SIZE), boundary];
}

function projectionVersion(db) {
  const tableCount = db.prepare(`SELECT count(*) AS count FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name IN ('history_threads', 'history_items')`).get().count;
  if (tableCount !== 2) invalid();
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (![0, 1, 2].includes(version)) invalid();
  return version;
}

function projectionPage(db, file, version, thread, input) {
  const { anchor } = input;
  const row = db.prepare(`SELECT substr(source_conversation_id, 1, 8193) AS source_id,
    substr(snapshot, 1, 129) AS snapshot, substr(coverage, 1, 10) AS coverage, item_count
    FROM history_threads WHERE thread_id = ?`).get(thread.id);
  if (!row) {
    if (anchor != null) anchorMissing();
    return { ...unavailable, items: [] };
  }
  if (row.source_id !== thread.importedSession.sourceConversationId) {
    fail('UW_IMPORTED_HISTORY_SOURCE_MISMATCH', '导入历史来源与当前会话不符');
  }
  const totalItems = row.item_count;
  if (typeof row.snapshot !== 'string' || !row.snapshot || row.snapshot.length > 128 || !['projected', 'partial'].includes(row.coverage) ||
      !Number.isSafeInteger(totalItems) || totalItems < 0) invalid();

  const durable = version >= 2;
  let anchorPosition;
  if (anchor != null) {
    if (!durable || !isMessageId(anchor)) anchorMissing();
    anchorPosition = db.prepare('SELECT position FROM history_items WHERE thread_id = ? AND message_id = ?')
      .get(thread.id, anchor)?.position;
    if (!Number.isSafeInteger(anchorPosition) || anchorPosition < 0 || anchorPosition >= totalItems) anchorMissing();
  }
  const identity = [file, input.spaceId, input.scopeRevision, thread.id, row.source_id, row.snapshot, totalItems, version];
  const [start, end] = pageRange(input.cursor, identity, totalItems, anchorPosition);
  const rows = db.prepare(`SELECT position, ${durable ? 'substr(message_id, 1, 55)' : 'NULL'} AS message_id, substr(role, 1, 10) AS role,
    CASE WHEN typeof(body) = 'text' THEN substr(CAST(body AS BLOB), 1, ?) END AS body,
    length(CAST(body AS BLOB)) > ? AS clipped,
    CASE WHEN typeof(timestamp) = 'text' AND length(CAST(timestamp AS BLOB)) <= 64 THEN timestamp END AS timestamp,
    truncated FROM history_items WHERE thread_id = ? AND position >= ? AND position < ?
    ORDER BY position LIMIT ?`).all(ITEM_BYTES, ITEM_BYTES, thread.id, start, end, PAGE_SIZE);
  if (rows.length !== end - start) invalid();
  const idPrefix = durable ? null : createHash('sha256').update(thread.id).digest('hex').slice(0, 24);
  const items = rows.map((item, index) => {
    if (item.position !== start + index || !['user', 'assistant'].includes(item.role) ||
        !(item.body instanceof Uint8Array) || ![0, 1].includes(item.truncated) ||
        (durable && !isMessageId(item.message_id))) invalid();
    // Streaming decode excludes a final code point cut by the byte limit.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(item.body, { stream: item.clipped === 1 });
    return { id: durable ? item.message_id : 'vault-history-' + idPrefix + '-' + item.position, role: item.role, text,
      timestamp: item.timestamp, truncated: Boolean(item.clipped || item.truncated) };
  });
  return { available: true, items, totalItems, coverage: row.coverage,
    nextCursor: start > 0 ? pageCursor(identity, start) : null,
    ...(durable ? { snapshot:row.snapshot, anchorMessageId: anchor ?? null, newerCursor: end < totalItems ? pageCursor(identity, end, 'n') : null } : {}) };
}

function withProjection(dir, missing, read) {
  dir = path.resolve(dir);
  const file = path.join(dir, HISTORY_FILE);
  let db;
  try {
    const stat = inspectProjection(dir, file);
    if (!stat) return missing();
    verifyStandalone(file, stat);
    const url = pathToFileURL(file);
    // A finished snapshot can be read without SQLite recovery or sidecars.
    url.searchParams.set('immutable', '1');
    db = new DatabaseSync(url.href, { readOnly: true });
    db.exec('PRAGMA trusted_schema = OFF');
    if (db.prepare('PRAGMA encoding').get().encoding !== 'UTF-8') invalid();
    const result = read(db, file, projectionVersion(db));
    if (!sameFile(stat, inspectProjection(dir, file))) changed();
    return result;
  } catch (error) {
    if (error.code?.startsWith('UW_IMPORTED_HISTORY_')) throw error;
    if (error.code === 'ENOENT') changed();
    fail('UW_IMPORTED_HISTORY_READ_FAILED', '读取导入历史失败，请刷新后重试');
  } finally { db?.close(); }
}

function readVaultHistoryProjection(dir, thread, input) {
  if (input.anchor != null && input.cursor != null) fail('UW_INVALID_INPUT', '仅可选择历史定位或分页');
  return withProjection(dir, () => {
    if (input.anchor != null) anchorMissing();
    return { ...unavailable, items: [] };
  }, (db, file, version) => projectionPage(db, file, version, thread, input));
}

function searchVaultHistoryProjection(dir, { query, limit = 20, threads, occurrences = false, includeCoverage = false, offset = 0 }) {
  if (typeof query !== 'string' || !query.trim() || query.length > 400 || query.includes('\0') ||
      !query.isWellFormed() || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    fail('UW_INVALID_INPUT', '导入历史搜索参数无效');
  }
  const queryLength = [...query].length;
  if (queryLength > 200) fail('UW_INVALID_INPUT', '导入历史搜索参数无效');
  if (!threads || typeof threads !== 'object' || Array.isArray(threads)) {
    fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '缺少导入历史的会话可见范围');
  }
  const coverage = (indexStatus, counts = {}) => {
    if (!includeCoverage) return {};
    const visible = Object.keys(threads).length, { projected = 0, partial = 0 } = counts;
    return { coverage: { indexStatus, visible, projected, partial, indexOnly: visible - projected - partial } };
  };
  const noIndex = () => ({ ...noSearchIndex, results: [], ...coverage('missing') });
  return withProjection(dir, noIndex, (db, _file, version) => {
    const counts = includeCoverage ? db.prepare(`SELECT count(*) FILTER (WHERE h.coverage = 'projected') AS projected,
      count(*) FILTER (WHERE h.coverage = 'partial') AS partial
      FROM json_each(?) AS permit JOIN history_threads h ON h.thread_id = permit.key AND h.source_conversation_id = permit.value
      WHERE h.item_count > 0`).get(JSON.stringify(threads)) : undefined;
    if (version < 2) return { ...noSearchIndex, results: [], ...coverage('legacy', counts) };
    const fts = queryLength >= 3;
    const source = fts
      ? 'history_fts JOIN history_items i ON i.rowid = history_fts.rowid'
      : 'allowed JOIN history_items i ON i.thread_id = allowed.thread_id';
    const join = fts ? 'JOIN allowed ON allowed.thread_id = i.thread_id' : '';
    const args = { $needle: query, $allowed: JSON.stringify(threads), $limit: limit + 1, $offset: offset };
    if (fts) args.$fts = '"' + query.replaceAll('"', '""') + '"';
    const rows = db.prepare(`WITH allowed AS MATERIALIZED (
      SELECT h.thread_id, h.source_conversation_id, substr(h.snapshot, 1, 129) AS snapshot FROM json_each($allowed) AS permit JOIN history_threads h
        ON h.thread_id = permit.key AND h.source_conversation_id = permit.value
    ), candidates AS MATERIALIZED (
      SELECT i.rowid AS row_id, i.thread_id, i.position, allowed.source_conversation_id, allowed.snapshot,
        CASE WHEN typeof(i.timestamp) = 'text' AND length(CAST(i.timestamp AS BLOB)) <= 64 THEN i.timestamp END AS timestamp,
        instr(i.body, $needle) AS match_at, ${fts ? 'history_fts.rank' : '0'} AS score
      FROM ${source} ${join}
      WHERE ${fts ? 'history_fts MATCH $fts AND ' : ''}instr(i.body, $needle) > 0
    ), ranked AS (
      SELECT *, count(*) OVER (PARTITION BY thread_id) AS match_count,
        row_number() OVER (PARTITION BY thread_id ORDER BY score, position DESC) AS ordinal
      FROM candidates
    ), best AS MATERIALIZED (
      SELECT * FROM ranked ${occurrences === true ? '' : 'WHERE ordinal = 1'}
      ORDER BY ordinal, score, match_count DESC, timestamp DESC, thread_id, position DESC LIMIT $limit OFFSET $offset
    )
    SELECT b.*, substr(i.message_id, 1, 55) AS message_id, substr(i.role, 1, 10) AS role, i.truncated,
      substr(i.body, max(1, b.match_at - 40), length($needle) + 80) AS snippet,
      min(40, b.match_at - 1) AS snippet_match_start,
      b.match_at > 41 AS has_prefix,
      length(i.body) >= max(1, b.match_at - 40) + length($needle) + 80 AS has_suffix
    FROM best b JOIN history_items i ON i.rowid = b.row_id
    ORDER BY b.ordinal, b.score, b.match_count DESC, b.timestamp DESC, b.thread_id, b.position DESC`).all(args);
    const results = rows.slice(0, limit).map(row => {
      if (typeof row.snapshot !== 'string' || !row.snapshot || row.snapshot.length > 128 || !isMessageId(row.message_id) || !['user', 'assistant'].includes(row.role) || ![0, 1].includes(row.truncated)) invalid();
      const prefix = row.has_prefix ? '…' : '';
      const snippet = prefix + row.snippet + (row.has_suffix ? '…' : '');
      const matchStart = prefix.length + [...row.snippet].slice(0, row.snippet_match_start).join('').length;
      return { threadId: row.thread_id, sourceConversationId: row.source_conversation_id, messageId: row.message_id,
        snapshot: row.snapshot, role: row.role, timestamp: row.timestamp, truncated: Boolean(row.truncated), matchCount: row.match_count, snippet,
        matchStart, matchEnd: matchStart + query.length };
    });
    return { available: true, results, hasMore: rows.length > limit, ...coverage('ready', counts) };
  });
}

module.exports = { readVaultHistoryProjection, searchVaultHistoryProjection };
