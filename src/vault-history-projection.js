'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const HISTORY_FILE = 'imported-history-v1.sqlite';
const PAGE_SIZE = 24;
const ITEM_BYTES = 16 * 1024;
const CURSOR = /^([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/;
const cursorKey = randomBytes(32);
const sqliteHeader = Buffer.from('SQLite format 3\0');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const unsafe = () => fail('UW_IMPORTED_HISTORY_UNSAFE_FILE', '导入历史文件或目录的所有权或状态无效');
const invalid = () => fail('UW_IMPORTED_HISTORY_INVALID_PROJECTION', '导入历史索引不完整或格式无效');
const changed = () => fail('UW_IMPORTED_HISTORY_CHANGED', '导入历史已更新，请重新加载');
const unavailable = { available: false, totalItems: 0, coverage: null, nextCursor: null };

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
    // The publisher atomically renames a finished DELETE-journal database.
    // A published WAL-mode database may have unread committed rows elsewhere.
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, 16).equals(sqliteHeader) || header[18] !== 1 || header[19] !== 1) invalid();
  } finally { fs.closeSync(fd); }
}

function pageCursor(identity, before) {
  const signature = createHmac('sha256', cursorKey).update(JSON.stringify([...identity, before])).digest('base64url');
  return before + '.' + signature;
}

function pageEnd(cursor, identity, totalItems) {
  if (cursor == null) return totalItems;
  const match = CURSOR.exec(cursor);
  const before = Number(match?.[1]);
  if (match?.[0] !== cursor || !Number.isSafeInteger(before) || before >= totalItems ||
      !timingSafeEqual(Buffer.from(cursor), Buffer.from(pageCursor(identity, before)))) {
    fail('UW_IMPORTED_HISTORY_STALE_CURSOR', '此导入历史分页已失效，请重新加载');
  }
  return before;
}

function projectionPage(db, file, thread, input) {
  const tableCount = db.prepare(`SELECT count(*) AS count FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name IN ('history_threads', 'history_items')`).get().count;
  if (tableCount !== 2) invalid();
  const row = db.prepare(`SELECT substr(source_conversation_id, 1, 8193) AS source_id,
    substr(snapshot, 1, 129) AS snapshot, substr(coverage, 1, 10) AS coverage, item_count
    FROM history_threads WHERE thread_id = ?`).get(thread.id);
  if (!row) return { ...unavailable, items: [] };
  if (row.source_id !== thread.importedSession.sourceConversationId) {
    fail('UW_IMPORTED_HISTORY_SOURCE_MISMATCH', '导入历史来源与当前会话不符');
  }
  const totalItems = row.item_count;
  if (typeof row.snapshot !== 'string' || !row.snapshot || row.snapshot.length > 128 || !['projected', 'partial'].includes(row.coverage) ||
      !Number.isSafeInteger(totalItems) || totalItems < 0) invalid();

  const identity = [file, input.spaceId, input.scopeRevision, thread.id, row.source_id, row.snapshot, totalItems];
  const end = pageEnd(input.cursor, identity, totalItems);
  const start = Math.max(0, end - PAGE_SIZE);
  const rows = db.prepare(`SELECT position, substr(role, 1, 10) AS role,
    CASE WHEN typeof(body) = 'text' THEN substr(CAST(body AS BLOB), 1, ?) END AS body,
    length(CAST(body AS BLOB)) > ? AS clipped,
    CASE WHEN typeof(timestamp) = 'text' AND length(CAST(timestamp AS BLOB)) <= 64 THEN timestamp END AS timestamp,
    truncated FROM history_items WHERE thread_id = ? AND position >= ? AND position < ?
    ORDER BY position LIMIT ?`).all(ITEM_BYTES, ITEM_BYTES, thread.id, start, end, PAGE_SIZE);
  if (rows.length !== end - start) invalid();
  const idPrefix = createHash('sha256').update(thread.id).digest('hex').slice(0, 24);
  const items = rows.map((item, index) => {
    if (item.position !== start + index || !['user', 'assistant'].includes(item.role) ||
        !(item.body instanceof Uint8Array) || ![0, 1].includes(item.truncated)) invalid();
    // Streaming decode excludes a final code point cut by the byte limit.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(item.body, { stream: item.clipped === 1 });
    return { id: 'vault-history-' + idPrefix + '-' + item.position, role: item.role, text,
      timestamp: item.timestamp, truncated: Boolean(item.clipped || item.truncated) };
  });
  return { available: true, items, totalItems, coverage: row.coverage,
    nextCursor: start > 0 ? pageCursor(identity, start) : null };
}

function readVaultHistoryProjection(dir, thread, input) {
  dir = path.resolve(dir);
  const file = path.join(dir, HISTORY_FILE);
  let db;
  try {
    const stat = inspectProjection(dir, file);
    if (!stat) return { ...unavailable, items: [] };
    verifyStandalone(file, stat);
    const url = pathToFileURL(file);
    // A finished snapshot can be read without SQLite recovery or sidecars.
    url.searchParams.set('immutable', '1');
    db = new DatabaseSync(url.href, { readOnly: true });
    db.exec('PRAGMA trusted_schema = OFF');
    if (db.prepare('PRAGMA encoding').get().encoding !== 'UTF-8') invalid();
    const result = projectionPage(db, file, thread, input);
    if (!sameFile(stat, inspectProjection(dir, file))) changed();
    return result;
  } catch (error) {
    if (error.code?.startsWith('UW_IMPORTED_HISTORY_')) throw error;
    if (error.code === 'ENOENT') changed();
    fail('UW_IMPORTED_HISTORY_READ_FAILED', '读取导入历史失败，请刷新后重试');
  } finally { db?.close(); }
}

module.exports = { readVaultHistoryProjection };
