'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { sha } = require('./unified-provenance');
const { readVaultHistoryProjection, searchVaultHistoryProjection } = require('./vault-history-projection');

const VAULT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const THREAD = /^thread_[a-f0-9]{40}$/;
const MESSAGE = /^vault-history-[a-f0-9]{40}$/;
const validId = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const validText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0');
function failure(code = 'UW_HISTORY_VAULT_UNAVAILABLE') {
  return Object.assign(new Error(code === 'UW_INVALID_INPUT' ? '历史搜索参数无效' : '资料库或原消息已不可访问'), { code });
}

function owned(file, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) ||
      stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) || fs.realpathSync(file) !== file) throw failure();
  return stat;
}
function stamp(stat, { wal = false } = {}) {
  // macOS can change an empty WAL's ctime on the first read-only open.
  const ctime = wal && stat.size === 0n ? '' : stat.ctimeNs;
  return [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, ctime].join(':');
}
function directoryId(dir) {
  const stat = owned(dir, true);
  return [stat.dev, stat.ino].join(':');
}
function readDocument(file, maxBytes) {
  const before = owned(file);
  if (before.size > BigInt(maxBytes)) throw failure();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(before)) throw failure();
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (stamp(owned(file)) !== stamp(before)) throw failure();
    return { value, stamp: stamp(before) };
  } finally { fs.closeSync(fd); }
}
function canonicalDesktopVaultPaths() {
  const osHome = os.userInfo().homedir;
  const support = path.join(osHome, 'Library', 'Application Support');
  return { osHome, defaultData: path.join(support, 'openbot'), depot: path.join(support, 'Bot Studio Vaults') };
}

function defaultVaultLocation(root) {
  if (process.platform !== 'darwin') return null;
  const { osHome, defaultData, depot } = canonicalDesktopVaultPaths();
  if (root !== depot) return null;
  try {
    const stat = fs.lstatSync(defaultData);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
        fs.realpathSync(defaultData) !== defaultData) return null;
    return { dataDir: defaultData, homeDir: osHome, vaultDir: defaultData, defaultProfile: true };
  } catch { return null; }
}

function marker(root, vaultId) {
  if (!validId(VAULT, vaultId)) throw failure('UW_INVALID_INPUT');
  const rootId = directoryId(root), vaultDir = path.join(root, vaultId), vaultIdentity = directoryId(vaultDir);
  const doc = readDocument(path.join(vaultDir, 'vault.json'), 16 * 1024);
  const { schema, name, vaultId: recorded } = doc.value;
  if (schema !== 'botstudio.vault/1' || recorded !== vaultId || !validText(name, 160)) throw failure();
  return { vaultId, vaultName: name, vaultDir, dataDir: path.join(vaultDir, 'data'), homeDir: path.join(vaultDir, 'home'),
    identity: [rootId, vaultIdentity, doc.stamp].join('|') };
}
function optionalFile(file) {
  try { return owned(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function workspaceFiles(file) {
  const main = owned(file), wal = optionalFile(file + '-wal'), shm = optionalFile(file + '-shm');
  if (!!wal !== !!shm || optionalFile(file + '-journal')) throw failure();
  // A reader may update WAL read marks. Check SHM identity, while WAL and main
  // content stamps cover concurrent commits, truncation and checkpointing.
  return { liveWal: Boolean(wal), identity: [stamp(main), wal && stamp(wal, { wal: true }), shm && `${shm.dev}:${shm.ino}`].join('|') };
}
function projectionStamp(dir) {
  const file = path.join(dir, 'imported-history-v1.sqlite');
  if (['-wal', '-shm', '-journal'].some(suffix => optionalFile(file + suffix))) throw failure();
  const stat = optionalFile(file);
  return stat && stamp(stat);
}

// Only the personal importer shape can be authorized offline. Additional access
// or project bindings require the live host's policies, so those rows stay out.
// Select individual fields to avoid copying thread handoffs or native sources.
function visibleThreads(db, vaultId, currentBots, threadId) {
  const sql = `SELECT t.id, t.body ->> '$.title' AS title, t.body ->> '$.importedSession.sourceConversationId' AS sourceId,
      b.id AS botRefId, b.body ->> '$.botId' AS botId
    FROM entities t JOIN entities b ON b.space_id = t.space_id AND b.type = 'BotInstanceRef' AND b.id = t.body ->> '$.botRef.id'
    WHERE t.space_id = 'personal' AND t.type = 'Thread' ${threadId ? 'AND t.id = ?' : ''}
      AND t.body ->> '$.spaceId' = 'personal' AND b.body ->> '$.spaceId' = 'personal'
      AND t.body ->> '$.type' = 'Thread' AND t.body ->> '$.id' = t.id
      AND b.body ->> '$.type' = 'BotInstanceRef' AND b.body ->> '$.id' = b.id
      AND t.body ->> '$.botRef.type' = 'BotInstanceRef' AND t.body ->> '$.importedSession.schema' = 'botstudio.local-vault-session/1'
      AND t.body ->> '$.messageSourceRef.sourceType' = 'unified-thread' AND t.body ->> '$.messageSourceRef.storeId' = 'personal'
      AND t.body ->> '$.messageSourceRef.nativeId' = t.id
      AND t.body ->> '$.deletedAt' IS NULL AND t.body ->> '$.archivedAt' IS NULL AND t.body ->> '$.revokedAt' IS NULL
      AND b.body ->> '$.deletedAt' IS NULL AND b.body ->> '$.archivedAt' IS NULL AND b.body ->> '$.revokedAt' IS NULL
      AND t.body ->> '$.executionBinding' IS NULL AND t.body ->> '$.accessSourceRef' IS NULL AND b.body ->> '$.accessSourceRef' IS NULL
      AND t.body ->> '$.ownerBotRef' IS NULL AND t.body ->> '$.executorBotRef' IS NULL
      AND b.body ->> '$.botRef' IS NULL AND b.body ->> '$.ownerBotRef' IS NULL AND b.body ->> '$.executorBotRef' IS NULL
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.space_id = 'personal' AND
        s.source_key = json_object('nativeId', t.id, 'sourceType', 'unified-thread', 'storeId', 'personal') AND
        (s.type <> 'Thread' OR s.entity_id <> t.id))`;
  const threads = Object.create(null), details = new Map();
  const rows = db.prepare(sql).iterate(...(threadId ? [threadId] : []));
  for (const row of rows) {
    const botName = currentBots.get(row.botId);
    if (!botName || !validText(row.sourceId, 8192) || !validText(row.title, 8192) ||
        row.botRefId !== 'botref_' + sha(['personal', row.botId]).slice(0, 40) ||
        row.id !== 'thread_' + sha(['owner-vault-import-v1', vaultId, row.sourceId]).slice(0, 40)) continue;
    threads[row.id] = row.sourceId;
    details.set(row.id, { botId: row.botId, botRef: { type: 'BotInstanceRef', id: row.botRefId }, botName, title: row.title });
  }
  return { threads, details };
}

const stalePage = () => Object.assign(new Error('搜索范围或历史已更新，请重新搜索'), { code: 'UW_HISTORY_SEARCH_STALE_CURSOR' });
function pageToken(rank, turn, revision) {
  const signature = sha(['vault-search-page/1', rank, turn, revision]);
  return Buffer.from(JSON.stringify([rank, turn, signature])).toString('base64url');
}
function pagePosition(cursor) {
  if (cursor == null) return { rank: 0, turn: 0 };
  if (typeof cursor !== 'string' || cursor.length > 180 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw stalePage();
  try {
    const parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parts) || parts.length !== 3 || !Number.isSafeInteger(parts[0]) || parts[0] < 0 ||
        parts[0] > Number.MAX_SAFE_INTEGER - 51 || !Number.isSafeInteger(parts[1]) || parts[1] < 0 ||
        typeof parts[2] !== 'string' || !/^[a-f0-9]{64}$/.test(parts[2])) throw stalePage();
    return { rank: parts[0], turn: parts[1] };
  } catch { throw stalePage(); }
}

class VaultHistoryLibrary {
  constructor({ dataDir, root } = {}) {
    this.root = root ? path.resolve(root) : null;
    this.dataDir = dataDir ? path.resolve(dataDir) : null;
  }
  catalogRoot() {
    if (this.root) return this.root;
    if (!this.dataDir) return null;
    if (path.basename(this.dataDir) === 'data') {
      const vaultDir = path.dirname(this.dataDir), root = path.dirname(vaultDir);
      try {
        const m = marker(root, path.basename(vaultDir));
        directoryId(m.dataDir); directoryId(m.homeDir);
        return root;
      } catch { return null; }
    }
    // Explicit QA profiles and unrelated custom homes must stay isolated. Only
    // the desktop's canonical default profile can enter the system user's depot.
    if (path.basename(this.dataDir) !== 'openbot') return null;
    const { defaultData, depot } = canonicalDesktopVaultPaths();
    return this.dataDir === defaultData && defaultVaultLocation(depot) ? depot : null;
  }
  vaultLocation(vaultId) {
    const root = this.catalogRoot();
    if (!root) throw failure();
    const m = marker(root, vaultId);
    directoryId(m.dataDir);
    directoryId(m.homeDir);
    const { identity, ...location } = m;
    return location;
  }
  list({ requireLocation = false } = {}) {
    const root = this.catalogRoot();
    if (!root) return [];
    try { directoryId(root); } catch (error) { if (error.code === 'ENOENT') return []; throw failure(); }
    const result = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !validId(VAULT, entry.name)) continue;
      try {
        const m = marker(root, entry.name);
        if (requireLocation) {
          directoryId(m.dataDir);
          directoryId(m.homeDir);
        }
        result.push({ vaultId: m.vaultId, vaultName: m.vaultName, current: m.dataDir === this.dataDir });
      } catch { /* Unpublished, replaced, or invalid marker. */ }
    }
    return result.sort((a, b) => a.vaultId.localeCompare(b.vaultId));
  }
  withVisible(vaultId, threadId, action) {
    const root = this.catalogRoot();
    if (!root) throw failure();
    const m = marker(root, vaultId), dir = path.join(m.dataDir, 'unified-workspace');
    const dirs = [m.dataDir, m.homeDir, dir], directoryIds = dirs.map(directoryId);
    const botFile = path.join(m.dataDir, 'bots.json'), bots = readDocument(botFile, 256 * 1024 * 1024);
    if (!Array.isArray(bots.value.bots)) throw failure();
    const currentBots = new Map();
    for (const bot of bots.value.bots) {
      if (!bot || bot.deletedAt || bot.revokedAt || bot.archivedAt || !validText(bot.id, 1024)) continue;
      if (currentBots.has(bot.id)) throw failure();
      currentBots.set(bot.id, validText(bot.name, 1024) ? bot.name : bot.id);
    }
    const file = path.join(dir, 'workspace.db'), before = workspaceFiles(file), uri = pathToFileURL(file);
    const historyStamp = projectionStamp(dir), botStamp = bots.stamp;
    const checkCurrent = () => {
      if (before.identity !== workspaceFiles(file).identity || botStamp !== stamp(owned(botFile)) ||
          directoryIds.some((id, index) => id !== directoryId(dirs[index])) || historyStamp !== projectionStamp(dir) ||
          root !== this.catalogRoot() || m.identity !== marker(root, vaultId).identity) throw failure();
    };
    // Closed WAL-mode workspaces often retain the WAL header after checkpoint.
    // An immutable reader is safe only while there are no SQLite journal files.
    uri.searchParams.set(before.liveWal ? 'mode' : 'immutable', before.liveWal ? 'ro' : '1');
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (![1, 2].includes(version) || db.prepare("SELECT count(*) AS n FROM pragma_table_list WHERE schema='main' AND type='table' AND name IN ('entities','sources')").get().n !== 2) throw failure();
      const visible = visibleThreads(db, vaultId, currentBots, threadId);
      const viewRevision = sha([m.identity, directoryIds, historyStamp, botStamp, before.identity]);
      const value = action(m, dir, visible, checkCurrent, viewRevision);
      checkCurrent();
      return value;
    } finally { db.close(); }
  }
  search({ query, limit = 20, cursor = null } = {}) {
    if (!validText(query, 400) || !query.isWellFormed() || [...query.trim()].length > 200 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw failure('UW_INVALID_INPUT');
    const { rank, turn } = pagePosition(cursor);
    const results = [], pages = [], unavailable = [], coverage = [], revisions = [];
    let hasMore = false;
    const catalog = this.list();
    if (cursor != null && turn >= catalog.length) throw stalePage();
    const views = catalog.map((entry, index) => {
      try {
        return this.withVisible(entry.vaultId, null, (m, dir, { threads, details }, checkCurrent, viewRevision) => {
          const offset = rank + (index < turn ? 1 : 0);
          const page = searchVaultHistoryProjection(dir, { query: query.trim(), limit, offset, threads, occurrences: true, includeCoverage: true });
          return { entry, checkCurrent, viewRevision, ...page, results: page.results.filter(hit => threads[hit.threadId] === hit.sourceConversationId).map(({ sourceConversationId, ...hit }) => {
            const { botId, ...display } = details.get(hit.threadId);
            return { ...hit, ...display, vaultId: m.vaultId, vaultName: m.vaultName, current: m.dataDir === this.dataDir };
          }) };
        });
      } catch { return { entry }; }
    });
    // Reading later vaults gives other processes time to revoke an earlier
    // result. Recheck every contributing snapshot immediately before merging.
    for (const found of views) {
      const { entry } = found;
      try {
        if (!found.checkCurrent) throw failure();
        found.checkCurrent();
        if (!found.available) unavailable.push({ ...entry, reason: 'index-unavailable' });
        coverage.push({ ...entry, ...found.coverage });
        revisions.push([entry.vaultId, found.viewRevision]); pages.push(found.results);
        if (found.hasMore) hasMore = true;
      } catch {
        revisions.push([entry.vaultId, null]); pages.push([]);
        unavailable.push({ ...entry, reason: 'vault-unavailable' });
        coverage.push({ ...entry, indexStatus: 'unavailable', visible: null, projected: null, partial: null, indexOnly: null });
      }
    }
    if (JSON.stringify(this.list()) !== JSON.stringify(catalog)) throw stalePage();
    const revision = sha([query.trim(), this.dataDir, this.catalogRoot(), revisions]);
    if (cursor != null && cursor !== pageToken(rank, turn, revision)) throw stalePage();
    const total = pages.reduce((n, page) => n + page.length, 0);
    let nextRank = rank, nextTurn = turn;
    // The global order is (local hit rank, vault index). Vaults before 'turn'
    // have already consumed that rank. Rotating the first pass resumes exactly
    // after the previous hit, including a page break in the middle of a round.
    for (let pass = 0; results.length < Math.min(total, limit); pass++) {
      for (let step = 0; step < pages.length; step++) {
        const index = (turn + step) % pages.length, hit = pages[index][pass];
        if (!hit) continue;
        results.push(hit);
        nextTurn = (index + 1) % pages.length;
        nextRank = rank + pass + Number(index < turn) + Number(nextTurn === 0);
        if (results.length === limit) break;
      }
    }
    hasMore ||= total > limit;
    return { results, hasMore, nextCursor: hasMore ? pageToken(nextRank, nextTurn, revision) : null, unavailable, coverage };
  }
  resolve({ vaultId, threadId, messageId, snapshot, query } = {}) {
    if (!validId(VAULT, vaultId) || !validId(THREAD, threadId) || (messageId !== null && !validId(MESSAGE, messageId)) ||
        (messageId === null && (snapshot != null || query != null)) ||
        (snapshot != null && !validText(snapshot, 128)) || (query != null && !validText(query, 400))) throw failure('UW_INVALID_INPUT');
    try {
      return this.withVisible(vaultId, threadId, (m, dir, { threads, details }) => {
        if (!details.has(threadId)) throw failure();
        const { identity, ...location } = m;
        if (messageId === null) return {...location, ...details.get(threadId), threadId, messageId, current:m.dataDir === this.dataDir};
        const thread = { id: threadId, importedSession: { sourceConversationId: threads[threadId] } };
        const page = readVaultHistoryProjection(dir, thread, { spaceId: 'personal', scopeRevision: 0, anchor: messageId });
        const item = page.items.find(item => item.id === messageId);
        if (page.anchorMessageId !== messageId || !item || (snapshot && page.snapshot !== snapshot) ||
            (query && !item.text.includes(query))) throw failure();
        return { ...location, ...details.get(threadId), threadId, messageId, snapshot: page.snapshot, current: m.dataDir === this.dataDir };
      });
    } catch { throw failure(); }
  }
}

module.exports = { VaultHistoryLibrary, canonicalDesktopVaultPaths, defaultVaultLocation, directoryId, readDocument };
