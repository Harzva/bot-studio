'use strict';

// Read-only compatibility adapter for Codex desktop state_5/history_1. No CLI,
// execution, auth, config, source migration, or source writes are permitted here.
const fs = require('node:fs');
const { sessionPreview } = require('../history-session-preview');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { execFileSync } = require('node:child_process');
const VERSION = 1;
const MAX_THREADS = 100000;
const MAX_PROJECT_SESSIONS = 32;
const MAX_PROJECT_DIRECTORIES = 512;
const MAX_SNAPSHOT_COPY_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_JSON = 8 * 1024 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_ITEM_BYTES = 256 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const str = (value, max = 8192) => typeof value === 'string' ? value.slice(0, max) : null;
const ident = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/.test(value);
const iso = n => Number.isFinite(Number(n)) && n != null && Math.abs(Number(n)) < 8640000000000000 ? new Date(Number(n)).toISOString() : null;
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function remoteThreadIds(desktop) {
  const remote = new Set();
  const hosts = desktop?.['thread-project-membership-host-ids'];
  const assignments = desktop?.['thread-project-assignments'];
  if (object(hosts)) {
    for (const [id, host] of Object.entries(hosts)) {
      if (typeof host === 'string' && host && host !== 'local') remote.add(id);
    }
  }
  if (object(assignments)) {
    for (const [id, assignment] of Object.entries(assignments)) {
      if (assignment?.projectKind === 'remote') remote.add(id);
    }
  }
  return remote;
}

function collectProjectDirectories({ sourceId, runtime, projects, threads = [], groupedDirectories = [] }) {
  const directories = new Map();
  function getDirectory(value) {
    if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value) || !path.isAbsolute(value)) return null;
    const canonicalPath = path.resolve(value);
    let row = directories.get(canonicalPath);
    if (!row) {
      row = { sourceId, runtime, canonicalPath, registered: false, threadCount: 0, lastActiveAt: 0 };
      directories.set(canonicalPath, row);
    }
    return row;
  }
  for (const project of projects) {
    for (const folder of project.roots || []) {
      const row = getDirectory(folder);
      if (row) row.registered = true;
    }
  }
  for (const thread of threads) {
    if (thread.archived) continue;
    const row = getDirectory(thread.cwd);
    if (!row) continue;
    row.threadCount++;
    row.lastActiveAt = Math.max(row.lastActiveAt, Date.parse(thread.updatedAt) || 0);
  }
  for (const { cwd, threadCount, lastActiveAt } of groupedDirectories) {
    const row = getDirectory(cwd);
    if (!row) continue;
    row.threadCount += threadCount;
    row.lastActiveAt = Math.max(row.lastActiveAt, lastActiveAt || 0);
  }
  return [...directories.values()];
}

function limitProjectDirectories(directories, truncated = false) {
  directories.sort((a, b) => b.lastActiveAt - a.lastActiveAt || Number(b.registered) - Number(a.registered) ||
    b.threadCount - a.threadCount || a.canonicalPath.localeCompare(b.canonicalPath) || a.sourceId.localeCompare(b.sourceId));
  return { directories: directories.slice(0, MAX_PROJECT_DIRECTORIES), truncated: truncated || directories.length > MAX_PROJECT_DIRECTORIES };
}
function ownedFile(file) {
  let st; try { st = fs.lstatSync(file); } catch { fail('CODEX_HISTORY_SOURCE_MISSING'); }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) fail('CODEX_HISTORY_UNSAFE_SOURCE');
  return st;
}
function safeRead(file, max = MAX_JSON) {
  const before = ownedFile(file);
  if (before.size > max) fail('CODEX_HISTORY_SOURCE_TOO_LARGE');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (st.ino !== before.ino || st.dev !== before.dev) fail('CODEX_HISTORY_SOURCE_CHANGED');
    const text = fs.readFileSync(fd, 'utf8');
    const after = fs.fstatSync(fd);
    if (stamp(after) !== stamp(st) || stamp(ownedFile(file)) !== stamp(st) || Buffer.byteLength(text) > max) fail('CODEX_HISTORY_SOURCE_CHANGED');
    return text;
  } finally { fs.closeSync(fd); }
}
function jsonFile(file) { try { return JSON.parse(safeRead(file)); } catch (e) { if (e.code?.startsWith('CODEX_HISTORY_')) throw e; fail('CODEX_HISTORY_INVALID_JSON'); } }
function stamp(st) { return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':'); }
function openDb(home, name, shape, maxVersion, snapshotRoot, retries = 2) {
  const file = path.join(home, name), wal = file + '-wal', journal = file + '-journal';
  const assertNoJournal = () => { if (fs.existsSync(journal) && ownedFile(journal).size > 0) fail('CODEX_HISTORY_READONLY_UNAVAILABLE'); };
  assertNoJournal();
  const directory = fs.mkdtempSync(path.join(snapshotRoot || os.tmpdir(), 'openbot-codex-read-'));
  fs.chmodSync(directory, 0o700);
  let db;
  try {
    const files = [file, ...(fs.existsSync(wal) ? [wal] : [])];
    const before = files.map(ownedFile);
    const copy = path.join(directory, name);
    for (let i = 0; i < files.length; i++) {
      const target = i === 0 ? copy : copy + '-wal';
      // APFS clone is cheap even for multi-GB history DBs. A bounded fallback
      // supports smaller stores on filesystems without copy-on-write cloning.
      try { fs.copyFileSync(files[i], target, fs.constants.COPYFILE_FICLONE_FORCE); }
      catch (e) {
        if (process.platform === 'darwin') {
          try { execFileSync('/bin/cp', ['-c', files[i], target], { timeout: 3000, stdio: 'ignore' }); }
          catch {
            // A verified external snapshot root cannot use same-volume APFS
            // clones. Copy a bounded source without falling back to the home.
            if (before.reduce((sum, st) => sum + st.size, 0) > MAX_SNAPSHOT_COPY_BYTES) fail('CODEX_HISTORY_SNAPSHOT_UNAVAILABLE');
            const free = fs.statfsSync(directory);
            if (free.bavail * free.bsize < before[i].size + 64 * 1024 * 1024) fail('CODEX_HISTORY_SNAPSHOT_UNAVAILABLE');
            fs.copyFileSync(files[i], target);
          }
        } else {
          if (before[i].size > 64 * 1024 * 1024) fail('CODEX_HISTORY_SNAPSHOT_UNAVAILABLE');
          fs.copyFileSync(files[i], target, fs.constants.COPYFILE_EXCL);
        }
      }
      fs.chmodSync(target, 0o600);
      if (fs.statSync(target).size !== before[i].size) fail('CODEX_HISTORY_SOURCE_CHANGED');
    }
    assertNoJournal();
    if (fs.existsSync(wal) !== (files.length === 2) || files.some((f, i) => stamp(ownedFile(f)) !== stamp(before[i]))) fail('CODEX_HISTORY_SOURCE_CHANGED');
    // SQLite may write SHM reader marks even with readOnly:true. It only opens
    // these owned copies; the source directory is never opened by SQLite.
    db = new DatabaseSync(copy, { readOnly: true, enableExtensions: false });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cell_size_check=ON; PRAGMA busy_timeout=100; BEGIN');
    if (maxVersion !== null) {
      const migration = db.prepare('SELECT MAX(version) AS version, MIN(success) AS success FROM _sqlx_migrations').get();
      if (!migration || !migration.version || migration.version > maxVersion || migration.success !== 1) fail('CODEX_HISTORY_UNSUPPORTED_SCHEMA');
    }
    for (const [table, fields] of Object.entries(shape)) {
      const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      if (fields.some(field => !columns.has(field))) fail('CODEX_HISTORY_UNSUPPORTED_SCHEMA');
    }
    return { db, sourceIdentity: hash([home, before[0].dev, before[0].ino].join('|')), close() {
      try { try { db.exec('ROLLBACK'); } finally { db.close(); } }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    } };
  } catch (e) {
    try { db?.close(); } catch {}
    fs.rmSync(directory, { recursive: true, force: true });
    if (e.code === 'CODEX_HISTORY_SOURCE_CHANGED' && retries > 0) return openDb(home, name, shape, maxVersion, snapshotRoot, retries - 1);
    if (e.code?.startsWith('CODEX_HISTORY_')) throw e;
    // SQLite distinguishes corrupt pages (11) and non-database bytes (26)
    // from a readable database whose schema this adapter does not support.
    const sqliteCode = Number.isInteger(e.errcode) ? e.errcode & 0xff : null;
    if (sqliteCode === 11 || sqliteCode === 26) fail('CODEX_HISTORY_CORRUPT_SOURCE');
    if (sqliteCode === 1) fail('CODEX_HISTORY_UNSUPPORTED_SCHEMA');
    // I/O, capacity and permission failures are not database format errors.
    fail('CODEX_HISTORY_READONLY_UNAVAILABLE');
  }
}
// State migrations 62–64 add thread attachments, model IDs and listing indexes.
// History migration 9 adds observation indexes. Neither changes the projection.
// Keep both reviewed version ceilings and required-column checks.
const STATE_SCHEMA_VERSION = 64;
const HISTORY_SCHEMA_VERSION = 9;
const STATE_SHAPE = {
  projects: ['id', 'name', 'position'], project_roots: ['project_id', 'position', 'path'],
  threads: ['id', 'rollout_path', 'project_id', 'title', 'name', 'created_at', 'updated_at', 'model', 'model_provider', 'cwd', 'source', 'history_mode', 'archived'],
};
const HISTORY_SHAPE = {
  thread_items: ['thread_id', 'turn_id', 'item_id', 'rollout_ordinal', 'created_at_ms', 'item_json', 'item_type', 'updated_at_ordinal'],
  thread_history_projection_state: ['thread_id', 'next_rollout_byte_offset', 'next_rollout_ordinal'],
};
function cursorRead(cursor, scope) {
  if (cursor == null) return null;
  try {
    if (typeof cursor !== 'string' || cursor.length > 4096) throw 0;
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value.v !== VERSION || value.scope !== scope || !Number.isSafeInteger(value.offset) || value.offset < 0) throw 0;
    return value;
  } catch { fail('CODEX_HISTORY_INVALID_CURSOR'); }
}
const cursorWrite = (scope, offset, extra = {}) => Buffer.from(JSON.stringify({ v: VERSION, scope, offset, ...extra })).toString('base64url');
function limitOf(value) { if (value == null) return 40; if (!Number.isSafeInteger(value) || value < 1 || value > 100) fail('CODEX_HISTORY_INVALID_ARGUMENT'); return value; }
function sourceKind(value) {
  if (typeof value !== 'string') return 'unknown';
  if (['cli', 'vscode', 'exec', 'appServer', 'unknown'].includes(value)) return value;
  if (value.startsWith('{')) return 'subagent';
  return 'unknown';
}
function createCodexHistoryAdapter({ homes = [], snapshotRoot } = {}) {
  if (snapshotRoot != null && (typeof snapshotRoot !== 'string' || !path.isAbsolute(snapshotRoot) || !fs.statSync(snapshotRoot).isDirectory() || fs.lstatSync(snapshotRoot).isSymbolicLink())) fail('CODEX_HISTORY_INVALID_ARGUMENT');
  if (!Array.isArray(homes) || homes.length > 16) fail('CODEX_HISTORY_INVALID_ARGUMENT');
  const sources = new Map();
  for (const entry of homes) {
    const requested = typeof entry === 'string' ? entry : entry?.path;
    if (typeof requested !== 'string' || !path.isAbsolute(requested)) fail('CODEX_HISTORY_INVALID_ARGUMENT');
    let home; try { home = fs.realpathSync(requested); } catch { home = path.resolve(requested); }
    const id = 'codex-source-' + hash(home).slice(0, 32);
    if (!sources.has(id)) sources.set(id, { id, home, label: str(entry?.label, 128) || (home.endsWith('/.codex') ? 'Codex' : 'Codex · ' + path.basename(home)) });
  }
  function sourceFor(id) { if (!sources.has(id)) fail('CODEX_HISTORY_SOURCE_NOT_FOUND'); return sources.get(id); }
  function publicSource(source, extra = {}) { return { id: source.id, label: source.label, sourceType: 'codex', readOnly: true, adapterVersion: VERSION, capabilities: { browse: true, resume: false }, ...extra }; }
  const projectId = (source, native) => `${source.id}:project:${native}`;
  const threadId = (source, native) => `${source.id}:thread:${native}`;
  function nativeThread(source, id) {
    const prefix = `${source.id}:thread:`;
    if (typeof id !== 'string' || !id.startsWith(prefix) || !ident(id.slice(prefix.length))) fail('CODEX_HISTORY_INVALID_ARGUMENT');
    return id.slice(prefix.length);
  }
  function verifyHome(source) {
    let actual; try { actual = fs.realpathSync(source.home); } catch { fail('CODEX_HISTORY_SOURCE_MISSING'); }
    if (actual !== source.home) fail('CODEX_HISTORY_UNSAFE_SOURCE');
    const owner = fs.statSync(actual);
    if (!owner.isDirectory() || (process.getuid && owner.uid !== process.getuid())) fail('CODEX_HISTORY_UNSAFE_SOURCE');
  }
  function inspectThread(sourceId, id) {
    const source = sourceFor(sourceId), nativeId = nativeThread(source, id);
    verifyHome(source);
    // Locate the resumable session from the small state database. The transcript
    // index is a separate, potentially much larger snapshot.
    const handle = openDb(source.home, 'state_5.sqlite', STATE_SHAPE, STATE_SCHEMA_VERSION, snapshotRoot);
    let row;
    try { row = handle.db.prepare('SELECT rollout_path,cwd,model FROM threads WHERE id=?').get(nativeId); }
    finally { handle.close(); }
    if (!row) fail('CODEX_HISTORY_THREAD_NOT_FOUND');
    rollout(source, row.rollout_path);
    return { thread: { id, nativeId, sourceId, cwd: str(row.cwd), model: str(row.model, 256) }, readOnly: true };
  }
  function catalog(source, directoriesOnly = false) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return readCatalog(source, directoriesOnly); }
      catch (e) { if (e.code !== 'CODEX_HISTORY_SOURCE_CHANGED' || attempt === 2) throw e; }
    }
  }
  function readCatalog(source, directoriesOnly) {
    verifyHome(source);
    const catalogFiles = ['state_5.sqlite', 'state_5.sqlite-wal', '.codex-global-state.json'];
    const catalogStamp = () => catalogFiles.map(name => { const file = path.join(source.home, name); return fs.existsSync(file) ? stamp(ownedFile(file)) : null; }).join('|');
    const beforeCatalog = catalogStamp();
    const warnings = [];
    const stateFile = path.join(source.home, '.codex-global-state.json'); let desktop = {};
    if (fs.existsSync(stateFile)) {
      try {
        const raw = jsonFile(stateFile);
        // Do not return, cache, log, or interpret any other global-state fields.
        for (const k of ['local-projects', 'thread-project-assignments', 'projectless-thread-ids', 'thread-project-membership-host-ids', 'app-server-project-id-by-legacy-project-id-by-host']) desktop[k] = raw[k];
      } catch (e) { warnings.push(e.code || 'CODEX_HISTORY_DESKTOP_STATE_UNAVAILABLE'); }
    }
    const handle = openDb(source.home, 'state_5.sqlite', STATE_SHAPE, STATE_SCHEMA_VERSION, snapshotRoot);
    let projects, rows, roots;
    const rowLimit = directoriesOnly ? MAX_PROJECT_DIRECTORIES : MAX_THREADS;
    try {
      projects = handle.db.prepare(directoriesOnly ? 'SELECT id FROM projects ORDER BY position,id' : 'SELECT id,name,position FROM projects ORDER BY position,id').all();
      roots = handle.db.prepare('SELECT project_id,path FROM project_roots ORDER BY position').all();
      if (directoriesOnly && warnings.length) {
        // A damaged Desktop index can hide remote ownership. Keep registered roots only.
        rows = [];
      } else if (directoriesOnly) {
        rows = handle.db.prepare(`SELECT cwd, COUNT(*) AS threadCount, MAX(updated_at) * 1000 AS lastActiveAt
          FROM threads WHERE archived = 0 AND typeof(cwd) = 'text' AND length(cwd) BETWEEN 1 AND 8192
            AND typeof(id) = 'text' AND length(id) BETWEEN 1 AND 1024
            AND id NOT IN (SELECT value FROM json_each(?))
          GROUP BY cwd COLLATE BINARY
          ORDER BY lastActiveAt DESC, threadCount DESC, cwd COLLATE BINARY LIMIT ?`)
          .all(JSON.stringify([...remoteThreadIds(desktop)]), rowLimit + 1);
      } else {
        rows = handle.db.prepare(`SELECT id,rollout_path,project_id,title,name,created_at,updated_at,model,model_provider,cwd,source,history_mode,archived
          FROM threads ORDER BY updated_at DESC,id LIMIT ?`).all(rowLimit + 1);
      }
    } finally { handle.close(); }
    const truncated = rows.length > rowLimit;
    if (truncated) { rows.pop(); if (!directoriesOnly) warnings.push('CODEX_HISTORY_THREAD_LIMIT'); }
    const pmap = new Map(projects.filter(p => ident(p.id)).map(p => [p.id, {
      id: projectId(source, p.id), nativeId: p.id, sourceId: source.id, sourceType: 'codex', name: str(p.name, 1024) || 'Untitled project', roots: [], threadCount: 0, archivedThreadCount: 0, membershipSource: 'native',
    }]));
    for (const root of roots) if (pmap.has(root.project_id) && typeof root.path === 'string') pmap.get(root.project_id).roots.push(str(root.path));
    const local = object(desktop['local-projects']) ? desktop['local-projects'] : {};
    const maps = desktop['app-server-project-id-by-legacy-project-id-by-host'];
    const migration = object(maps?.['local:' + source.home]) ? maps['local:' + source.home] : {};
    const aliases = new Map();
    for (const [legacyId, p] of Object.entries(local)) {
      if (!ident(legacyId) || !object(p) || p.id !== legacyId) continue;
      const native = ident(migration[legacyId]) && pmap.has(migration[legacyId]) ? migration[legacyId] : legacyId;
      aliases.set(legacyId, native);
      if (!pmap.has(native)) pmap.set(native, { id: projectId(source, native), nativeId: native, sourceId: source.id, sourceType: 'codex', name: str(p.name, 1024) || 'Untitled project', roots: Array.isArray(p.rootPaths) ? p.rootPaths.filter(x => typeof x === 'string').map(x => str(x)) : [], threadCount: 0, archivedThreadCount: 0, membershipSource: 'desktop-state' });
    }
    if (directoriesOnly) {
      if (catalogStamp() !== beforeCatalog) fail('CODEX_HISTORY_SOURCE_CHANGED');
      return { directories: collectProjectDirectories({ sourceId: source.id, runtime: 'codex', projects: pmap.values(), groupedDirectories: rows }),
        truncated: truncated || warnings.length > 0 };
    }
    const assignments = object(desktop['thread-project-assignments']) ? desktop['thread-project-assignments'] : {};
    const membershipHosts = object(desktop['thread-project-membership-host-ids']) ? desktop['thread-project-membership-host-ids'] : {};
    const projectless = new Set(Array.isArray(desktop['projectless-thread-ids']) ? desktop['projectless-thread-ids'] : []);
    const unassigned = { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 };
    const threads = rows.filter(r => ident(r.id)).map(r => {
      let pid = pmap.has(r.project_id) ? r.project_id : null;
      let membership = pid ? 'assigned' : projectless.has(r.id) ? 'projectless' : 'unknown';
      if (!pid && membership !== 'projectless') {
        const a = assignments[r.id]; const host = membershipHosts[r.id];
        if (object(a) && a.projectKind === 'local' && (!host || host === 'local')) {
          const mapped = aliases.get(a.projectId) || a.projectId;
          if (pmap.has(mapped)) { pid = mapped; membership = 'assigned'; }
        }
      }
      const group = pid ? pmap.get(pid) : unassigned;
      group[r.archived ? 'archivedThreadCount' : 'threadCount']++;
      if (membership === 'unknown') unassigned.unknownCount++;
      return { id: threadId(source, r.id), nativeId: r.id, sourceId: source.id, projectId: pid ? projectId(source, pid) : null,
        title: str(r.name, 4096) || str(r.title, 4096) || 'Untitled conversation', archived: Boolean(r.archived), cwd: str(r.cwd),
        model: str(r.model, 256) || null, modelProvider: str(r.model_provider, 256) || null, modelEvidence: r.model ? 'thread-metadata' : 'unknown',
        sourceKind: sourceKind(r.source), updatedAt: iso(r.updated_at * 1000), createdAt: iso(r.created_at * 1000), historyMode: str(r.history_mode, 32) || 'unknown', membership,
        _rolloutPath: r.rollout_path };
    });
    if (catalogStamp() !== beforeCatalog) fail('CODEX_HISTORY_SOURCE_CHANGED');
    return { source: publicSource(source, { status: warnings.length ? 'partial' : 'available', projectCount: pmap.size, threadCount: threads.length }), projects: [...pmap.values()], threads, unassigned, warnings, truncated };
  }
  function cleanThread(thread) { const { _rolloutPath, ...dto } = thread; return dto; }
  function discoverSources() {
    return [...sources.values()].map(source => {
      try { return catalog(source).source; } catch (e) { return publicSource(source, { status: e.code === 'CODEX_HISTORY_CORRUPT_SOURCE' ? 'corrupt' : e.code === 'CODEX_HISTORY_UNSUPPORTED_SCHEMA' ? 'unsupported' : 'unavailable', projectCount: null, threadCount: null, errorCode: e.code?.startsWith('CODEX_HISTORY_') ? e.code : 'CODEX_HISTORY_UNAVAILABLE' }); }
    });
  }
  function previewSources() {
    const available = [];
    for (const source of sources.values()) {
      try {
        verifyHome(source);
        ownedFile(path.join(source.home, 'state_5.sqlite'));
        available.push(publicSource(source));
      } catch (_) {
        // Full history discovery still shows unavailable sources.
      }
    }
    return available;
  }
  function listSessionPreview(sourceId) {
    return sessionPreview(catalog(sourceFor(sourceId)), cleanThread);
  }
  function listProjects(sourceId) {
    const c = catalog(sourceFor(sourceId));
    return { source: c.source, projects: c.projects, unassigned: c.unassigned, warnings: c.warnings, truncated: c.truncated };
  }
  function listThreads(sourceId, { projectId: pid = null, allProjects = false, archived = false, query = '', cursor = null, limit } = {}) {
    const source = sourceFor(sourceId), c = catalog(source), size = limitOf(limit);
    if (typeof allProjects !== 'boolean' || typeof archived !== 'boolean' || typeof query !== 'string' || query.length > 512 || (!allProjects && pid !== null && !c.projects.some(p => p.id === pid))) fail('CODEX_HISTORY_INVALID_ARGUMENT');
    const matched = c.threads.filter(t => (allProjects || t.projectId === pid) && t.archived === archived && t.title.toLowerCase().includes(query.toLowerCase()));
    const scope = hash(JSON.stringify([sourceId, allProjects ? '*' : pid, archived, query, matched.map(t => [t.id, t.updatedAt, t.title])]));
    const page = cursorRead(cursor, scope); const start = page?.offset || 0;
    const items = matched.slice(start, start + size).map(cleanThread);
    return { items, total: matched.length, nextCursor: start + size < matched.length ? cursorWrite(scope, start + size) : null, warnings: c.warnings, truncated: c.truncated };
  }
  function projectDirectories(sourceIds, deadlineAt = Infinity) {
    const allowed = sourceIds === undefined ? null : new Set(sourceIds);
    const directories = [];
    let truncated = false;
    for (const source of sources.values()) {
      if (allowed && !allowed.has(source.id)) continue;
      if (!fs.existsSync(source.home)) continue;
      if (Date.now() >= deadlineAt) { truncated = true; break; }
      try {
        const catalogResult = catalog(source, true);
        const result = limitProjectDirectories(catalogResult.directories, catalogResult.truncated);
        directories.push(...result.directories);
        truncated ||= result.truncated;
      } catch (_) { truncated = true; }
    }
    return limitProjectDirectories(directories, truncated);
  }
  function projectSessions(cwd) {
    let readable = 0;
    let partial = false;
    const sessions = [];
    for (const source of sources.values()) {
      try {
        verifyHome(source);
        const stateFile = path.join(source.home, '.codex-global-state.json');
        const desktopStamp = () => fs.existsSync(stateFile) ? stamp(ownedFile(stateFile)) : null;
        const beforeDesktop = desktopStamp();
        const desktop = beforeDesktop ? jsonFile(stateFile) : null;
        const remoteIds = remoteThreadIds(desktop);
        const handle = openDb(source.home, 'state_5.sqlite', STATE_SHAPE, STATE_SCHEMA_VERSION, snapshotRoot);
        let rows;
        try {
          // A source's native project labels and assignments are irrelevant to
          // local worktree membership. Include projectless rows in the same cwd,
          // while excluding threads explicitly hosted on another device.
          rows = handle.db.prepare(`SELECT id, name, updated_at FROM threads
            WHERE cwd COLLATE BINARY = ? AND archived = 0
              AND id NOT IN (SELECT value FROM json_each(?))
            ORDER BY updated_at DESC, id LIMIT ?`).all(cwd, JSON.stringify([...remoteIds]), MAX_PROJECT_SESSIONS + 1);
        } finally {
          handle.close();
        }
        if (desktopStamp() !== beforeDesktop) fail('CODEX_HISTORY_SOURCE_CHANGED');
        for (const row of rows) {
          if (typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id)) {
            partial = true;
            continue;
          }
          sessions.push({ sourceId: source.id, threadId: threadId(source, row.id), nativeId: row.id,
            title: str(row.name, 4096) || 'Codex 会话',
            updatedAt: iso(row.updated_at == null ? null : row.updated_at * 1000) });
        }
        readable++;
        if (rows.length > MAX_PROJECT_SESSIONS) partial = true;
      } catch (_) {
        partial = true;
      }
    }
    const status = !readable ? 'unavailable' : partial || sessions.length > MAX_PROJECT_SESSIONS ? 'partial' : 'available';
    sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.threadId.localeCompare(b.threadId));
    return { status, sessions: sessions.slice(0, MAX_PROJECT_SESSIONS) };
  }
  function rollout(source, file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail('CODEX_HISTORY_HISTORY_MISSING');
    const rel = path.relative(source.home, file);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !['sessions', 'archived_sessions'].includes(rel.split(path.sep)[0])) fail('CODEX_HISTORY_UNSAFE_SOURCE');
    let current = source.home;
    for (const part of rel.split(path.sep).slice(0, -1)) { current = path.join(current, part); if (fs.lstatSync(current).isSymbolicLink()) fail('CODEX_HISTORY_UNSAFE_SOURCE'); }
    return ownedFile(file);
  }
  function textContent(content) {
    if (!Array.isArray(content)) return '';
    return content.map(c => {
      if (!object(c)) return '';
      if (['text', 'input_text', 'output_text'].includes(c.type)) return str(c.text, 32768) || '';
      if (['image', 'input_image', 'localImage'].includes(c.type)) return '[Image attachment]';
      return '[Unsupported attachment]';
    }).join('\n').slice(0, 32768);
  }
  const eventLabels = { commandExecution: 'Command execution', fileChange: 'File change', collabAgentToolCall: 'Agent delegation', subAgentActivity: 'Agent activity', webSearch: 'Web search', mcpToolCall: 'Tool call', dynamicToolCall: 'Tool call', imageGeneration: 'Image generation', imageView: 'Image viewed', contextCompaction: 'Context compacted', plan: 'Plan updated', sleep: 'Waiting' };
  function indexedItem(row) {
    if (['reasoning', 'functionCallOutput', 'additionalTools', 'systemMessage', 'developerMessage'].includes(row.item_type)) return null;
    let item; try { item = JSON.parse(row.item_json); } catch { return { id: row.item_id, turnId: row.turn_id, kind: 'unsupported', text: 'Unreadable history item', timestamp: iso(row.created_at_ms), model: null, modelEvidence: 'unknown' }; }
    if (!object(item)) return { id: row.item_id, turnId: row.turn_id, kind: 'unsupported', text: 'Unreadable history item', timestamp: iso(row.created_at_ms), model: null, modelEvidence: 'unknown' };
    const base = { id: row.item_id, turnId: row.turn_id, timestamp: iso(row.created_at_ms), model: null, modelEvidence: 'unknown' };
    if (item.type === 'userMessage') return { ...base, kind: 'user', text: textContent(item.content), truncated: JSON.stringify(item.content || []).length > 32768 };
    if (item.type === 'agentMessage') return { ...base, kind: 'assistant', text: str(item.text, 32768) || '', truncated: typeof item.text === 'string' && item.text.length > 32768 };
    if (eventLabels[item.type]) return { ...base, kind: 'event', text: eventLabels[item.type], eventType: item.type };
    return { ...base, kind: 'unsupported', text: 'Unsupported history item' };
  }
  function indexedHistory(source, thread, options) {
    const handle = openDb(source.home, 'thread_history_1.sqlite', HISTORY_SHAPE, HISTORY_SCHEMA_VERSION, snapshotRoot);
    try {
      const db = handle.db, tid = thread.nativeId;
      const state = db.prepare('SELECT next_rollout_byte_offset,next_rollout_ordinal FROM thread_history_projection_state WHERE thread_id=?').get(tid);
      const revision = db.prepare('SELECT COUNT(*) AS count,MAX(rollout_ordinal) AS last,MAX(updated_at_ordinal) AS updated FROM thread_items WHERE thread_id=?').get(tid);
      let stat = null, warning = null; try { stat = rollout(source, thread._rolloutPath); } catch (e) { warning = e.code || 'CODEX_HISTORY_HISTORY_MISSING'; }
      const scope = hash(JSON.stringify([source.id, thread.id, 'index', handle.sourceIdentity, state, revision, thread.archived]));
      const page = cursorRead(options.cursor, scope), start = page?.offset || 0, limit = limitOf(options.limit);
      // Query by ordinal using Codex's native index. Bounded raw pages retain a
      // cursor even when all items are deliberately hidden.
      const rows = db.prepare(`SELECT item_id,turn_id,rollout_ordinal,created_at_ms,item_type,CASE WHEN length(item_json)<=? THEN item_json ELSE NULL END AS item_json FROM thread_items WHERE thread_id=? AND rollout_ordinal>=? AND item_type NOT IN ('reasoning','functionCallOutput','additionalTools','systemMessage','developerMessage') ORDER BY rollout_ordinal LIMIT ?`).all(MAX_ITEM_BYTES, tid, start, limit + 1);
      const more = rows.length > limit; if (more) rows.pop();
      const items = rows.map(indexedItem).filter(Boolean);
      const indexedBytes = state?.next_rollout_byte_offset ?? null;
      const complete = Boolean(stat && state && indexedBytes === stat.size);
      const turnColumns = complete && !more ? new Set(db.prepare('PRAGMA table_info(thread_turns)').all().map(column => column.name)) : null;
      const nativeTurnCount = turnColumns?.has('thread_id') && turnColumns.has('turn_id')
        ? db.prepare('SELECT COUNT(DISTINCT turn_id) AS count FROM thread_turns WHERE thread_id=?').get(tid).count : null;
      return { thread: cleanThread(thread), items, nextCursor: more ? cursorWrite(scope, rows.at(-1).rollout_ordinal + 1) : null, readOnly: true,
        coverage: { status: complete ? 'complete' : 'partial', reason: complete ? null : warning || (!state ? 'CODEX_HISTORY_NOT_INDEXED' : 'CODEX_HISTORY_INDEX_LAG'), indexedBytes, rolloutBytes: stat?.size ?? null, source: 'thread-history-index',
          ...(nativeTurnCount !== null ? { nativeTurnCount, nativeTurnEvidence: 'codex-thread-turns' } : {}) }, warnings: warning ? [warning] : [] };
    } finally { handle.close(); }
  }
  function legacyHistory(source, thread, options) {
    const stat = rollout(source, thread._rolloutPath);
    const scope = hash(JSON.stringify([source.id, thread.id, stat.ino, stat.dev, stat.size, stat.mtimeMs]));
    const page = cursorRead(options.cursor, scope), start = page?.offset || 0, limit = limitOf(options.limit);
    const fd = fs.openSync(thread._rolloutPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (stamp(fs.fstatSync(fd)) !== stamp(stat)) fail('CODEX_HISTORY_SOURCE_CHANGED');
      const buffer = Buffer.alloc(Math.min(MAX_PAGE_BYTES, Math.max(0, stat.size - start)));
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
      const items = []; let offset = 0, turnId = null, model = null, blocked = false, malformedTail = false;
      // Reconstruct the nearest preceding context from bounded source bytes;
      // caller-provided cursor fields never serve as model/turn evidence.
      if (start > 0) {
        if (start > stat.size) fail('CODEX_HISTORY_INVALID_CURSOR');
        const lookbackStart = Math.max(0, start - MAX_PAGE_BYTES);
        const prior = Buffer.alloc(start - lookbackStart);
        fs.readSync(fd, prior, 0, prior.length, lookbackStart);
        if (prior.at(-1) !== 10) fail('CODEX_HISTORY_INVALID_CURSOR');
        const lines = prior.toString('utf8').split('\n');
        if (lookbackStart > 0) lines.shift();
        for (let i = lines.length - 1; i >= 0; i--) {
          let record; try { record = JSON.parse(lines[i]); } catch { continue; }
          if (record.type === 'turn_context') { turnId = str(record.payload?.turn_id, 1024); model = str(record.payload?.model, 256); break; }
        }
      }
      while (offset < bytes && items.length < limit) {
        let newline = buffer.indexOf(10, offset);
        const noNewline = newline < 0;
        if (noNewline && start + bytes < stat.size) { blocked = true; break; }
        if (noNewline) newline = bytes;
        const lineOffset = start + offset; const line = buffer.subarray(offset, newline).toString('utf8'); offset = Math.min(bytes, newline + 1);
        let record; try { record = JSON.parse(line); } catch { if (noNewline) malformedTail = true; items.push({ id: 'byte-' + lineOffset, kind: 'unsupported', text: 'Unreadable history item', turnId }); continue; }
        const item = record.payload;
        if (!object(item)) continue;
        if (record.type === 'session_meta' && item.id !== thread.nativeId) fail('CODEX_HISTORY_IDENTITY_MISMATCH');
        if (record.type === 'turn_context') { turnId = str(item.turn_id, 1024); model = str(item.model, 256); }
        if (record.type !== 'response_item') continue;
        if (item.type !== 'message') continue;
        if (['system', 'developer', 'tool'].includes(item.role)) continue;
        if (!['user', 'assistant'].includes(item.role)) { items.push({ id: str(item.id, 1024) || 'byte-' + lineOffset, turnId, kind: 'unsupported', text: 'Unsupported history item', timestamp: str(record.timestamp, 128), model: null, modelEvidence: 'unknown' }); continue; }
        if (item.role === 'assistant' && item.channel != null && !['final', 'commentary'].includes(item.channel)) continue;
        items.push({ id: str(item.id, 1024) || 'byte-' + lineOffset, turnId, kind: item.role, text: textContent(item.content), truncated: JSON.stringify(item.content || []).length > 32768, timestamp: str(record.timestamp, 128), model, modelEvidence: model ? 'turn-metadata' : 'unknown' });
      }
      const after = fs.fstatSync(fd);
      if (stamp(after) !== stamp(stat) || stamp(ownedFile(thread._rolloutPath)) !== stamp(stat)) fail('CODEX_HISTORY_SOURCE_CHANGED');
      const next = start + offset;
      return { thread: cleanThread(thread), items, nextCursor: next > start && next < stat.size ? cursorWrite(scope, next) : null, readOnly: true,
        coverage: { status: next === stat.size && !malformedTail ? 'complete' : 'partial', reason: malformedTail ? 'CODEX_HISTORY_INCOMPLETE_RECORD' : blocked || (next === start && next < stat.size) ? 'CODEX_HISTORY_RECORD_TOO_LARGE' : next < stat.size ? 'CODEX_HISTORY_MORE_PAGES' : null, indexedBytes: next, rolloutBytes: stat.size, source: 'legacy-rollout' }, warnings: [] };
    } finally { fs.closeSync(fd); }
  }
  function readThread(sourceId, id, options = {}) {
    const source = sourceFor(sourceId); nativeThread(source, id);
    const c = catalog(source), thread = c.threads.find(t => t.id === id);
    if (!thread) fail('CODEX_HISTORY_THREAD_NOT_FOUND');
    if (thread.historyMode === 'paginated') return indexedHistory(source, thread, options);
    if (thread.historyMode === 'legacy') return legacyHistory(source, thread, options);
    fail('CODEX_HISTORY_UNSUPPORTED_HISTORY');
  }
  function resolveNativeThread(nativeId) {
    if (!ident(nativeId)) return { parent: null };
    const matches = [];
    for (const source of sources.values()) {
      let thread;
      try { thread = catalog(source).threads.find(row => row.nativeId === nativeId); }
      catch (_) { continue; }
      if (thread) matches.push({ sourceId: source.id, threadId: thread.id, nativeThreadId: thread.nativeId });
      if (matches.length > 1) return { parent: null };
    }
    return { parent: matches[0] || null };
  }
  return Object.freeze({ discoverSources, previewSources, listSessionPreview, listProjects, listThreads, readThread, inspectThread, projectSessions, projectDirectories, resolveNativeThread });
}
module.exports = { createCodexHistoryAdapter, collectProjectDirectories, limitProjectDirectories,
  readOnlyFiles: Object.freeze({ ownedFile, safeRead, stamp, openDb }) };
