'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib=require('node:zlib');
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { TextDecoder } = require('node:util');
const { filesystemIdentity, parseFilesystemIdentity, sameFilesystemIdentity } = require('./fs-identity');
const tick = () => new Promise(resolve => setImmediate(resolve));
const fail = (code, message) => { throw Object.assign(new Error(message || code), { code }); };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const dbFile = path.join(workerData.dir, 'file-identities.sqlite');
const indexFile = path.join(workerData.dir, 'file-content-index.sqlite');
for (const filename of [dbFile, indexFile]) if (fs.existsSync(filename) && (!fs.lstatSync(filename).isFile() || fs.lstatSync(filename).isSymbolicLink())) fail('UNSAFE_STORAGE');
const identities = new DatabaseSync(dbFile);
if(identities.prepare('PRAGMA user_version').get().user_version>1)fail('UNSUPPORTED_IDENTITY_SCHEMA');
// The 100k-file name projection is about 24 MiB. A 32 MiB page-cache
// budget keeps repeated literal searches from cycling through an 8 MiB cache.
// This is SQLite's cache budget, not a bound on the worker's total memory.
identities.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-32768;
 CREATE TABLE IF NOT EXISTS roots(root_key TEXT PRIMARY KEY,root_id TEXT NOT NULL,space_id TEXT NOT NULL,host_id TEXT NOT NULL,path TEXT NOT NULL,identity TEXT NOT NULL,revision TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'unindexed',coverage TEXT NOT NULL DEFAULT '{}',updated_at INTEGER);
 CREATE TABLE IF NOT EXISTS files(file_id TEXT PRIMARY KEY,root_key TEXT NOT NULL,relative_path TEXT NOT NULL,parent_path TEXT NOT NULL,identity TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,signature TEXT NOT NULL,content_digest TEXT,seen INTEGER NOT NULL,deleted_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS files_path ON files(root_key,relative_path,deleted_at);
 CREATE INDEX IF NOT EXISTS files_inode ON files(root_key,identity,deleted_at);
 CREATE INDEX IF NOT EXISTS files_parent ON files(root_key,parent_path,deleted_at);
 CREATE TABLE IF NOT EXISTS locations(file_id TEXT NOT NULL,revision INTEGER NOT NULL,relative_path TEXT NOT NULL,observed_at INTEGER NOT NULL,PRIMARY KEY(file_id,revision));`);
for(const [name,type] of [['excluded_at','INTEGER'],['name_fold','TEXT'],['content_status','TEXT']])if(!identities.prepare('PRAGMA table_info(files)').all().some(column=>column.name===name))identities.exec('ALTER TABLE files ADD COLUMN '+name+' '+type);
// Literal name matching scans this small, ordered projection instead of
// loading every file's identity/content metadata before knowing it matches.
identities.exec('CREATE INDEX IF NOT EXISTS files_name_search ON files(root_key,relative_path,file_id,name_fold) WHERE deleted_at IS NULL AND excluded_at IS NULL');
// A reconciliation pass is not a new searchable revision. Keep its tombstone
// epoch separate so an unchanged periodic scan preserves results and cursors.
if (!identities.prepare('PRAGMA table_info(roots)').all().some(column => column.name === 'scan_generation')) {
  identities.exec('ALTER TABLE roots ADD COLUMN scan_generation INTEGER NOT NULL DEFAULT 0; UPDATE roots SET scan_generation=generation');
}
const identityVersion=identities.prepare('PRAGMA user_version').get().user_version;if(identityVersion>1)fail('UNSUPPORTED_IDENTITY_SCHEMA');identities.exec('PRAGMA user_version=1');
let index, indexRecovery = false;
function openIndex() {
  try {
    const db = new DatabaseSync(indexFile); db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-32768;');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('index integrity');
    if(db.prepare('PRAGMA user_version').get().user_version!==2){db.exec('DROP TRIGGER IF EXISTS contents_ai;DROP TRIGGER IF EXISTS contents_ad;DROP TRIGGER IF EXISTS contents_au;DROP TABLE IF EXISTS grams;DROP TABLE IF EXISTS contents;PRAGMA user_version=2;');identities.exec("UPDATE roots SET status='unindexed'");}
    db.exec(`CREATE TABLE IF NOT EXISTS contents(rowid INTEGER PRIMARY KEY,file_id TEXT UNIQUE NOT NULL,root_key TEXT NOT NULL,relative_path TEXT NOT NULL,revision INTEGER NOT NULL,text BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS contents_root ON contents(root_key,relative_path,file_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(text,content='',contentless_delete=1,tokenize='trigram',detail=none);
      CREATE TRIGGER IF NOT EXISTS contents_ad AFTER DELETE ON contents BEGIN DELETE FROM grams WHERE rowid=old.rowid; END;`);
    return db;
  } catch (error) {
    if (indexRecovery) throw error;
    indexRecovery = true;
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(indexFile + suffix)) fs.renameSync(indexFile + suffix, indexFile + '.corrupt-' + Date.now() + suffix);
    identities.exec("UPDATE roots SET status='unindexed'"); return openIndex();
  }
}
index = openIndex();
// Fixed synchronous statements are safe to reuse after get/run/all returns.
// Iterators keep their own statements because a search can yield while another
// request runs on this worker. Never retain parameter-dependent SQL here.
const statementCaches = new Map([[identities, new Map()], [index, new Map()]]);
function prepared(db, sql) {
  const cache = statementCaches.get(db);
  let statement = cache.get(sql);
  if (!statement) { statement = db.prepare(sql); cache.set(sql, statement); }
  return statement;
}

const jobs = new Map(), watchers = new Map(), invalidated = new Set();
let closing = false; const cancellations = new Map();
index.function('uw_alive', id => { const token=cancellations.get(id); if (token && Atomics.load(token, 0)) fail('CANCELLED'); return 1; });
const rootKey = root => root.spaceId + '\0' + root.id;
const identity = stat => filesystemIdentity(stat);
const signature = stat => [stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
function coarseTimestampOverlap(row, stat) {
  // HFS+ reports both times at whole-second precision. An observation made in
  // that same second cannot rule out a later equal-size write with the same
  // signature. Recheck through that window; subsequent stable scans retain
  // the metadata-only fast path.
  const second = 1000000000n;
  return row && stat.mtimeNs % second === 0n && stat.ctimeNs % second === 0n &&
    row.updated_at < Number(stat.ctimeNs / 1000000n) + 1000;
}
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const emit = event => parentPort.postMessage({ event });
function checkRoot(root, create = false) {
  if (root.hostId !== 'local') fail('ROOT_REMOTE_UNSUPPORTED');
  let canonical, stat;
  try { canonical = fs.realpathSync(root.path); stat = fs.statSync(canonical, { bigint: true }); }
  catch (error) { fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE'); }
  if (canonical !== root.path || !stat.isDirectory()) fail('ROOT_PATH_CHANGED');
  const key = rootKey(root), prior = prepared(identities, 'SELECT * FROM roots WHERE root_key=?').get(key);
  if (prior && !sameFilesystemIdentity(prior.identity, identity(stat))) fail('ROOT_REPLACED', 'A new worktree at the same path requires a new binding.');
  if (prior && (prior.host_id !== root.hostId || prior.space_id !== root.spaceId)) fail('ROOT_IDENTITY_MISMATCH');
  if (create) {
    prepared(identities, `INSERT INTO roots(root_key,root_id,space_id,host_id,path,identity,revision) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(root_key) DO UPDATE SET path=excluded.path,identity=excluded.identity,revision=excluded.revision`).run(key, root.id, root.spaceId, root.hostId, root.path, identity(stat), JSON.stringify(root.revision));
    invalidated.delete(key);
  } else if (invalidated.has(key)) fail('ROOT_ACCESS_DENIED');
  return { key, prior, stat };
}
function safePath(root, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).some(part => part === '..') || relativePath.includes('\0')) fail('PATH_OUTSIDE_ROOT');
  const filename = path.resolve(root.path, relativePath);
  if (!inside(root.path, filename)) fail('PATH_OUTSIDE_ROOT');
  let cursor = root.path;
  for (const part of relativePath.split('/').filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) fail('SYMLINK_UNSUPPORTED', 'Symbolic links are visible but are not followed.');
  }
  if (!inside(root.path, fs.realpathSync(filename))) fail('PATH_OUTSIDE_ROOT');
  return filename;
}
function readPinned(root, relativePath, before) {
  const filename = safePath(root, relativePath);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const pinned = fs.fstatSync(fd, { bigint: true });
    if (!pinned.isFile() || identity(pinned) !== identity(before) || signature(pinned) !== signature(before)) fail('FILE_CHANGED');
    safePath(root, relativePath);
    if (!(Number(pinned.mode) & 0o444)) fail('FILE_UNREADABLE');
    if (Number(pinned.size) > workerData.maxTextBytes) fail('FILE_TOO_LARGE');
    const bytes = fs.readFileSync(fd), after = fs.fstatSync(fd, { bigint: true });
    safePath(root, relativePath);
    const located=fs.lstatSync(filename,{bigint:true});
    if (identity(located)!==identity(pinned)||signature(located)!==signature(pinned)||signature(after) !== signature(pinned) || bytes.length !== Number(after.size)) fail('FILE_CHANGED');
    if (bytes.includes(0)) fail('FILE_BINARY');
    let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('FILE_ENCODING_UNSUPPORTED'); }
    return { text, digest: digest(bytes) };
  } finally { fs.closeSync(fd); }
}
const ignoredDirectories = new Set(['.git', '.hg', '.svn', 'node_modules', 'dist', 'build', '.next', '.cache', '__pycache__']);
const credentials = /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials(?:\..*)?|secrets?(?:\..*)?)$|\.(?:pem|p12|pfx|key)$/i;
function ignoreRules(root,base='') {
  const result = [];
  // Rules are intentionally an explicitly documented bounded subset: *, **,
  // ?, directory suffixes and ordered ! negation. No external Git process.
  for (const name of ['.gitignore', '.ignore', '.openbotignore']) {
    try {
      const relative=base?base+'/'+name:name, filename = safePath(root, relative), stat = fs.statSync(filename, { bigint: true });
      if (Number(stat.size) > 65536) continue;
      for (let line of readPinned(root, relative, stat).text.split(/\r?\n/)) {
        line = line.trim(); if (!line || line.startsWith('#')) continue;
        const negative = line.startsWith('!'); if (negative) line = line.slice(1);
        const anchored = line.startsWith('/'); if (anchored) line = line.slice(1);
        const directory = line.endsWith('/'); if (directory) line = line.slice(0, -1);
        const pattern = line.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
        const basePattern=base.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        result.push({ regex: new RegExp((base?'^'+basePattern+'/':'')+(anchored || line.includes('/') ? (base?'':'^') : (base?'(?:.*/)?':'(?:^|/)')) + pattern + (directory ? '(?:/.*)?$' : '$')), negative });
      }
    } catch (error) { if (!['ENOENT', 'SYMLINK_UNSUPPORTED', 'FILE_ENCODING_UNSUPPORTED'].includes(error.code)) throw error; }
  }
  return result;
}
function excluded(relativePath, kind, rules) {
  const parts = relativePath.split('/');
  if (parts.some(p => ignoredDirectories.has(p)) || credentials.test(parts.at(-1))) return true;
  let ignored = false;
  for (const rule of rules) if (rule.regex.test(relativePath + (kind === 'directory' ? '/' : '')) || rule.regex.test(relativePath)) ignored = !rule.negative;
  return ignored;
}
function coverage(root) {
  const row = prepared(identities, 'SELECT * FROM roots WHERE root_key=?').get(rootKey(root));
  return { rootId: root.id, hostId: root.hostId, path: root.path, worktree: root.worktree, status: row?.status || 'unindexed',
    indexRevision: row?.generation || 0, updatedAt: row?.updated_at || null, scanning: jobs.has(rootKey(root)), ...JSON.parse(row?.coverage || '{}'),
    exclusions: ['repository internals', 'dependencies/build outputs', 'credential-like names', 'root .gitignore/.ignore/.openbotignore rules'],
    symlinks: 'visible; not followed', encoding: 'UTF-8', maxTextBytes: workerData.maxTextBytes, watcher: watchers.has(rootKey(root)) ? 'active' : 'periodic-rescan' };
}
function fileResult(root, row) {
  return { fileRef: { fileId: row.file_id, rootId: root.id, revision: row.revision }, fileId: row.file_id, rootId: root.id,
    spaceId: root.spaceId, hostId: root.hostId, worktree: root.worktree, relativePath: row.relative_path, name: path.posix.basename(row.relative_path),
    kind: row.kind, revision: row.revision, digest: row.content_digest, deletedAt: row.deleted_at,
    indexRevision: prepared(identities, 'SELECT generation FROM roots WHERE root_key=?').get(rootKey(root))?.generation || 0 };
}
function watchRoot(root) {
  const key = rootKey(root); if (watchers.has(key)) return;
  try {
    const watcher = fs.watch(root.path, { recursive: true, persistent: false }, (_event,filename) => {
      prepared(identities, "UPDATE roots SET status='stale' WHERE root_key=? AND status<>'indexing'").run(key);
      emit({ type: 'dirty', spaceId: root.spaceId, rootId: root.id,paths:filename?[String(filename)]:null });
    });
    watcher.on('error', () => { watcher.close(); watchers.delete(key); emit({ type: 'dirty', spaceId: root.spaceId, rootId: root.id }); });
    watchers.set(key, watcher);
  } catch { /* periodic rescans are mandatory even when recursive watch fails */ }
}
async function indexRoot(root, watch, changedPaths, cancellation) {
  const { key, prior } = checkRoot(root, true);
  if (jobs.has(key)) return jobs.get(key);
  const run = (async () => {
    const generation = Math.max(prior?.scan_generation || 0, prior?.generation || 0) + 1, at = Date.now();
    let searchableChanged = false, batchChanged = false;
    const markChanged = () => {
      if (batchChanged) return;
      // Scans yield after committed batches. Each changed visible batch needs
      // its own revision, including changes after an earlier page was read.
      prepared(identities, 'UPDATE roots SET generation=generation+1 WHERE root_key=?').run(key);
      batchChanged = true;
      searchableChanged = true;
    };
    const counts = { discovered: 0, nameCovered: 0, contentCovered: 0, directories: 0, ignored: 0, binary: 0, tooLarge: 0, unreadable: 0, unsupportedEncoding: 0, symlinkCount: 0, unstable: 0 };
    const retainCoverage=prior?.status==='ready';
    prepared(identities, 'UPDATE roots SET status=?,scan_generation=?,coverage=? WHERE root_key=?').run(retainCoverage?'ready':'indexing',generation,retainCoverage?prior.coverage:JSON.stringify(counts),key);
    const rules=ignoreRules(root);
    let parents=[''], rootLeaves=null;
    const notifiedPaths = new Set(Array.isArray(changedPaths) ? changedPaths : []);
    if(prior?.updated_at&&Array.isArray(changedPaths)&&changedPaths.length&&changedPaths.length<=100&&!changedPaths.some(p=>/(^|\/)(?:\.gitignore|\.ignore|\.openbotignore)$/.test(p))){
      parents=[...new Set(changedPaths.map(p=>{if(typeof p!=='string'||path.isAbsolute(p)||p.split(/[\\/]/).includes('..'))fail('PATH_OUTSIDE_ROOT');const parent=path.posix.dirname(p);return parent==='.'?'':parent;}))];
      parents=parents.filter(p=>!parents.some(other=>other!==p&&(!other||p.startsWith(other+'/'))));
      // A known root-level file event must not recursively rescan every sibling
      // directory. Directory/ignore/ambiguous events keep full reconciliation.
      if (changedPaths.every(relative => {
        if (!relative || /[\\/]/.test(relative) || excluded(relative, 'file', rules)) return false;
        const known = prepared(identities, 'SELECT kind FROM files WHERE root_key=? AND relative_path=? AND deleted_at IS NULL').get(key, relative);
        if (known?.kind === 'directory') return false;
        try {
          const stat = fs.lstatSync(path.join(root.path, relative));
          return stat.isFile() || stat.isSymbolicLink();
        } catch (error) { return error.code === 'ENOENT'; }
      })) rootLeaves = new Set(changedPaths);
    }
    const incremental=Boolean(rootLeaves)||!parents.includes(''),stack=parents.map(parent=>{const parts=parent.split('/'),inherited=[...rules];for(let i=1;i<parts.length;i++)inherited.push(...ignoreRules(root,parts.slice(0,i).join('/')));return {parent,rules:inherited};}),inaccessible=[],excludedPaths=[];
    let processed = 0, transaction = false;
    const begin = () => { identities.exec('BEGIN'); index.exec('BEGIN'); transaction=true; };
    const commit = () => { index.exec('COMMIT'); identities.exec('COMMIT'); transaction=false; batchChanged=false; };
    begin();
    try {
    while (stack.length) {
      if (closing || invalidated.has(key)) fail('CANCELLED');if(cancellation&&Atomics.load(new Int32Array(cancellation),0))fail('INDEX_PAUSED');
      const next=stack.pop(),parent=next.parent,localRules=parent?next.rules.concat(ignoreRules(root,parent)):next.rules; let entries;
      try { entries = fs.readdirSync(safePath(root, parent), { withFileTypes: true }); }
      catch { counts.unreadable++; inaccessible.push(parent); continue; }
      for (const entry of entries) {
        if (rootLeaves && !parent && !rootLeaves.has(entry.name)) continue;
        if (closing || invalidated.has(key)) fail('CANCELLED');if(cancellation&&Atomics.load(new Int32Array(cancellation),0))fail('INDEX_PAUSED');
        const relative = parent ? parent + '/' + entry.name : entry.name;
        const kind = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'unsupported';
        if (excluded(relative, kind, localRules)) { counts.ignored++; excludedPaths.push(relative); continue; }
        const observedAt = Date.now();
        let stat; try { stat = fs.lstatSync(path.join(root.path, relative), { bigint: true }); } catch { counts.unstable++; continue; }
        if (kind === 'directory') { counts.directories++; stack.push({parent:relative,rules:localRules}); }
        else { counts.discovered++; if (kind === 'symlink') counts.symlinkCount++; }
        const inode = identity(stat), sig = signature(stat);
        let row = prepared(identities, 'SELECT * FROM files WHERE root_key=? AND relative_path=? AND deleted_at IS NULL').get(key, relative);
        if (row && !sameFilesystemIdentity(row.identity, inode)) {
          markChanged();
          prepared(identities, 'UPDATE files SET deleted_at=?,revision=revision+1 WHERE file_id=?').run(at, row.file_id);
          prepared(index, 'DELETE FROM contents WHERE file_id=?').run(row.file_id); row = null;
        }
        if (!row && Number(stat.birthtimeNs || 0) > 0) {
          let candidates = prepared(identities, 'SELECT * FROM files WHERE root_key=? AND identity=? AND deleted_at IS NULL').all(key, inode);
          if (!candidates.length && process.platform === 'darwin') {
            const parsed = parseFilesystemIdentity(inode);
            if (parsed) {
              candidates = prepared(identities, 'SELECT * FROM files WHERE root_key=? AND identity LIKE ? AND deleted_at IS NULL')
                .all(key, '%:' + parsed.ino + ':' + parsed.birthtime)
                .filter(candidate => sameFilesystemIdentity(candidate.identity, inode));
            }
          }
          if (candidates.length === 1 && !fs.existsSync(path.join(root.path, candidates[0].relative_path))) row = candidates[0];
        }
        let changed = !row || row.signature !== sig || row.relative_path !== relative;
        let verifiedRead;
        if (!changed && kind === 'file' && row.content_digest &&
            (notifiedPaths.has(relative) || coarseTimestampOverlap(row, stat))) {
          // Explicit leaf notifications and ambiguous coarse timestamps must
          // compare bytes before deciding that the cached revision is current.
          try { verifiedRead = readPinned(root, relative, stat); changed = verifiedRead.digest !== row.content_digest; }
          catch { changed = true; }
        }
        if (changed || row?.excluded_at != null) markChanged();
        const revision = row ? row.revision + (changed ? 1 : 0) : 1, fileId = row?.file_id || 'file_' + crypto.randomUUID();
        let contentDigest = row?.content_digest || null,contentStatus=row?.content_status||null;
        if (kind === 'file') {
          counts.nameCovered++;
          const cached = prepared(index, 'SELECT revision FROM contents WHERE file_id=?').get(fileId);
          if (changed || !cached || cached.revision !== revision) {
            prepared(index, 'DELETE FROM contents WHERE file_id=?').run(fileId);
            try {
              const read = verifiedRead || readPinned(root, relative, stat); contentDigest = read.digest;
              // Also covers a rebuilt content cache whose FileRefs survived.
              markChanged();
              const inserted=prepared(index, 'INSERT INTO contents(file_id,root_key,relative_path,revision,text) VALUES(?,?,?,?,?)').run(fileId,key,relative,revision,zlib.deflateRawSync(read.text,{level:1}));
              prepared(index, 'INSERT INTO grams(rowid,text) VALUES(?,?)').run(inserted.lastInsertRowid,read.text);contentStatus='covered';
              counts.contentCovered++;
            } catch (error) {
              const count = { FILE_TOO_LARGE: 'tooLarge', FILE_BINARY: 'binary', FILE_ENCODING_UNSUPPORTED: 'unsupportedEncoding', FILE_CHANGED: 'unstable' }[error.code] || 'unreadable';
              counts[count]++; contentDigest = null;contentStatus=count;
              if (cached || row?.content_status !== contentStatus || row?.content_digest) markChanged();
            }
          } else counts.contentCovered++;
        }
        const nameFold = relative.toLocaleLowerCase('und');
        if (!changed && row.excluded_at == null && row.parent_path === parent && row.kind === kind && row.content_digest === contentDigest && row.content_status === contentStatus && row.name_fold === nameFold) {
          // An unchanged scan only advances reconciliation bookkeeping (and heals
          // macOS APFS st.dev drift in identity without bumping searchable revision).
          if (row.identity !== inode) {
            prepared(identities, 'UPDATE files SET identity=?,seen=?,updated_at=? WHERE file_id=?').run(inode,generation,observedAt,fileId);
          } else {
            prepared(identities, 'UPDATE files SET seen=?,updated_at=? WHERE file_id=?').run(generation,observedAt,fileId);
          }
        } else {
          prepared(identities, `INSERT INTO files(file_id,root_key,relative_path,parent_path,identity,kind,revision,signature,content_digest,seen,deleted_at,created_at,updated_at,name_fold,content_status) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)
            ON CONFLICT(file_id) DO UPDATE SET relative_path=excluded.relative_path,parent_path=excluded.parent_path,identity=excluded.identity,kind=excluded.kind,revision=excluded.revision,signature=excluded.signature,content_digest=excluded.content_digest,seen=excluded.seen,excluded_at=NULL,updated_at=excluded.updated_at,name_fold=excluded.name_fold,content_status=excluded.content_status`).run(fileId,key,relative,parent,inode,kind,revision,sig,contentDigest,generation,row?.created_at || at,observedAt,nameFold,contentStatus);
        }
        if (changed) prepared(identities, 'INSERT OR IGNORE INTO locations VALUES(?,?,?,?)').run(fileId, revision, relative, Date.now());
        if (++processed % 50 === 0) {
          if(!retainCoverage)prepared(identities, 'UPDATE roots SET coverage=? WHERE root_key=?').run(JSON.stringify(counts), key);
          emit({ type: 'progress', rootId: root.id, spaceId: root.spaceId, changed: searchableChanged, ...counts, rssBytes:process.memoryUsage().rss }); commit(); await tick(); begin();
        }
      }
    }
    // Restrict reconciliation before materializing rows. A root-level file
    // notification otherwise loads every unrelated unseen file in the corpus.
    // Binary ranges use '/' and its successor '0', preserving literal prefix
    // semantics for names containing SQL wildcard characters or Unicode.
    const scopes = rootLeaves ? [...rootLeaves] : incremental ? parents : [];
    const scopeArgs = [];
    const scopeSql = scopes.map(prefix => {
      if (rootLeaves) scopeArgs.push(prefix);
      scopeArgs.push(prefix + '/', prefix + '0');
      return (rootLeaves ? 'relative_path=? OR ' : '') + '(relative_path>=? AND relative_path<?)';
    }).map(clause => '(' + clause + ')').join(' OR ');
    const unseen = identities.prepare('SELECT file_id,relative_path,excluded_at FROM files WHERE root_key=? AND seen<>? AND deleted_at IS NULL' +
      (scopeSql ? ' AND (' + scopeSql + ')' : '') +
      ' AND (relative_path>? OR (relative_path=? AND file_id>?)) ORDER BY relative_path,file_id LIMIT 500');
    let afterPath = '', afterId = '';
    while (true) {
      // Use bounded snapshots, not an active SQLite iterator whose source rows
      // are mutated below. The ordering keys themselves never change here.
      const unseenRows = unseen.all(key,generation,...scopeArgs,afterPath,afterPath,afterId);
      if (!unseenRows.length) break;
      const last = unseenRows[unseenRows.length - 1];
      afterPath = last.relative_path; afterId = last.file_id;
      for (const removed of unseenRows) {
        if (inaccessible.some(prefix => !prefix || removed.relative_path === prefix || removed.relative_path.startsWith(prefix + '/'))) continue;
        if(excludedPaths.some(prefix=>removed.relative_path===prefix||removed.relative_path.startsWith(prefix+'/'))) { if (!removed.excluded_at) markChanged(); prepared(index, 'DELETE FROM contents WHERE file_id=?').run(removed.file_id);prepared(identities, 'UPDATE files SET excluded_at=? WHERE file_id=?').run(Date.now(),removed.file_id);continue; }
        markChanged();
        prepared(identities, 'UPDATE files SET deleted_at=?,revision=revision+1 WHERE file_id=?').run(Date.now(), removed.file_id);
        prepared(index, 'DELETE FROM contents WHERE file_id=?').run(removed.file_id);
      }
    }
    if(incremental){
      const aggregate=prepared(identities, "SELECT kind,content_status,count(*) AS n FROM files WHERE root_key=? AND deleted_at IS NULL AND excluded_at IS NULL GROUP BY kind,content_status").all(key);
      for(const field of Object.keys(counts))counts[field]=0;counts.ignored=JSON.parse(prior.coverage||'{}').ignored||0;
      for(const row of aggregate){if(row.kind==='directory')counts.directories+=row.n;else counts.discovered+=row.n;if(row.kind==='file')counts.nameCovered+=row.n;if(row.kind==='symlink')counts.symlinkCount+=row.n;if(row.content_status==='covered')counts.contentCovered+=row.n;else if(row.content_status&&counts[row.content_status]!==undefined)counts[row.content_status]+=row.n;}
    }
    if (!prior?.updated_at || JSON.stringify(counts) !== prior.coverage) markChanged();
    commit();
    } catch(error) { if(transaction){index.exec('ROLLBACK');identities.exec('ROLLBACK');} throw error; }
    checkRoot(root);
    prepared(identities, 'UPDATE roots SET status=?,coverage=?,updated_at=? WHERE root_key=?').run(counts.unreadable || counts.unstable ? 'partial' : 'ready',JSON.stringify(counts),Date.now(),key);
    if (watch) watchRoot(root);
    const result = { ...coverage(root), scanning: false }; emit({ type: 'indexed', spaceId: root.spaceId, rootId: root.id, changed: searchableChanged, coverage: result }); return result;
  })().catch(error => {
    prepared(identities, 'UPDATE roots SET status=? WHERE root_key=?').run(invalidated.has(key)?'revoked':error.code==='INDEX_PAUSED'?'paused':'stale',key);throw error;
  }).finally(() => jobs.delete(key));
  jobs.set(key, run); return run;
}
function cursorDecode(cursor, signature) {
  if (!cursor) return 0;
  try { const value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); if (value.signature !== signature || !Number.isSafeInteger(value.offset) || value.offset < 0) fail('CURSOR_STALE'); return value.offset; }
  catch { fail('CURSOR_STALE'); }
}
const cursorEncode = (offset, signature) => Buffer.from(JSON.stringify({ offset, signature })).toString('base64url');
function boundLimit(value) { if (value === undefined) return 50; if (!Number.isSafeInteger(value) || value < 1 || value > 200) fail('INVALID_REQUEST'); return value; }
async function search(input, cancellation) {
  const { roots, queryId, query, kind = 'name', caseSensitive = false } = input;
  if (typeof query !== 'string' || !query.length || query.length > 512 || query.includes('\0') || !['name','content'].includes(kind)) fail('INVALID_QUERY');
  const coverageList = roots.map(root => { checkRoot(root); return coverage(root); });
  const cursorSignature = digest(JSON.stringify([roots.map(root => [root.id,root.revision]),coverageList.map(c=>c.indexRevision),query,kind,caseSensitive,input.scopeRevision]));
  const offset = cursorDecode(input.cursor,cursorSignature), limit = boundLimit(input.limit), needle = caseSensitive ? query : query.toLocaleLowerCase('und');
  const hits = []; let skipped = 0, scanned = 0, more = false;
  const fresh = (root,row) => { try { const st=fs.statSync(safePath(root,row.relative_path),{bigint:true}); if(!sameFilesystemIdentity(row.identity,identity(st))||signature(st)!==row.signature||!(Number(st.mode)&0o444))throw new Error();return true; } catch { const cov=coverageList.find(c=>c.rootId===root.id);cov.status='stale';emit({type:'dirty',spaceId:root.spaceId,rootId:root.id});return false;} }; 
  const cancellationId=crypto.randomUUID(); cancellations.set(cancellationId,new Int32Array(cancellation));
  const stopped = () => { if (Atomics.load(new Int32Array(cancellation),0) || closing) fail('CANCELLED'); };
  const add = item => { if (skipped++ < offset) return false; if (hits.length === limit) { more = true; return true; } hits.push(item); return false; };
  try {
    outer: for (const root of roots) {
      const key = rootKey(root);
      if (kind === 'name') {
        for (const candidate of identities.prepare('SELECT file_id,relative_path,name_fold FROM files WHERE root_key=? AND deleted_at IS NULL AND excluded_at IS NULL AND instr('+ (caseSensitive?'relative_path':'name_fold') +',?)>0 ORDER BY relative_path,file_id').iterate(key,needle)) {
          const row = prepared(identities, 'SELECT * FROM files WHERE file_id=? AND root_key=? AND deleted_at IS NULL AND excluded_at IS NULL').get(candidate.file_id,key);
          if (!row) continue;
          stopped(); const haystack = caseSensitive ? row.relative_path : row.relative_path.toLocaleLowerCase('und'), start = haystack.indexOf(needle);
          if (start >= 0 && fresh(root,row) && add({ ...fileResult(root,row),line:null,start,end:start+query.length,snippet:row.relative_path })) break outer;
          if (++scanned % 512 === 0) await tick();
        }
      } else {
        // FTS trigram preselects candidates; literal matching below is the
        // authority, including %, _, quotes, Chinese and case sensitivity.
        const points = Array.from(query.toLowerCase());
        const gram = points.length >= 3 ? points.slice(0,3).join('') : null;
        const sql = gram ? 'SELECT c.* FROM grams CROSS JOIN contents c ON c.rowid=grams.rowid WHERE grams MATCH ? AND c.root_key=? AND uw_alive(?) ORDER BY c.relative_path,c.file_id' : 'SELECT c.* FROM contents c WHERE c.root_key=? AND uw_alive(?) ORDER BY c.relative_path,c.file_id';
        const args = gram ? ['"'+gram.replace(/"/g,'""')+'"',key,cancellationId] : [key,cancellationId];
        for (const doc of index.prepare(sql).iterate(...args)) {
          stopped();
          doc.text=zlib.inflateRawSync(doc.text).toString('utf8');
          const haystack = caseSensitive ? doc.text : doc.text.toLocaleLowerCase('und');
          let start = haystack.indexOf(needle), previous = 0, line = 1;
          while (start >= 0) {
            stopped(); for (let p=previous;p<start;p++) if (doc.text.charCodeAt(p)===10) line++;
            previous=start;
            const row = prepared(identities, 'SELECT * FROM files WHERE file_id=? AND deleted_at IS NULL').get(doc.file_id);
            if (!row || row.revision !== doc.revision || !fresh(root,row)) break;
            const lineStart = doc.text.lastIndexOf('\n',start-1)+1, endAt=doc.text.indexOf('\n',start);
            const snippetStart=Math.max(lineStart,start-120), snippetEnd=Math.min(endAt<0?doc.text.length:endAt,start+query.length+160);
            if (add({ ...fileResult(root,row),line,start:start-lineStart,end:start-lineStart+query.length,snippet:doc.text.slice(snippetStart,snippetEnd),snippetStart:snippetStart-lineStart })) break outer;
            start=haystack.indexOf(needle,start+Math.max(1,query.length));
          }
          if (++scanned % 64 === 0) await tick();
        }
      }
    }
    stopped();
    if (roots.some((root, i) => coverage(root).indexRevision !== coverageList[i].indexRevision)) fail('CURSOR_STALE', 'The searchable contents changed during this query.');
    roots.forEach((root, i) => { coverageList[i].scanning = jobs.has(rootKey(root)); });
    return { queryId,items:hits,cursor:more?cursorEncode(offset+hits.length,cursorSignature):null,truncated:more,
      complete:!more&&coverageList.every(c=>!c.scanning&&c.status==='ready'&&(kind==='name'||!(c.unreadable||c.unstable||c.binary||c.tooLarge||c.unsupportedEncoding||c.symlinkCount))),coverage:coverageList,scanned };
  } catch (error) { stopped(); throw error; }
  finally { cancellations.delete(cancellationId); }
}
function tree(input) {
  const root=input.roots[0]; checkRoot(root); const key=rootKey(root), limit=boundLimit(input.limit);
  let parent='';
  if (input.parentFileId) {
    const row=prepared(identities, 'SELECT * FROM files WHERE root_key=? AND file_id=? AND deleted_at IS NULL AND excluded_at IS NULL').get(key,input.parentFileId);
    if (!row || row.kind!=='directory') fail('FILE_NOT_FOUND'); parent=row.relative_path;
  }
  const cov=coverage(root), sig=digest(JSON.stringify([key,parent,cov.indexRevision,root.revision])), offset=cursorDecode(input.cursor,sig);
  const rows=prepared(identities, 'SELECT * FROM files WHERE root_key=? AND parent_path=? AND deleted_at IS NULL AND excluded_at IS NULL ORDER BY kind,relative_path,file_id LIMIT ? OFFSET ?').all(key,parent,limit+1,offset);
  return { items:rows.slice(0,limit).map(row=>fileResult(root,row)),cursor:rows.length>limit?cursorEncode(offset+limit,sig):null,coverage:cov };
}
function preview(input) {
  const root=input.roots[0]; checkRoot(root);
  const row=prepared(identities, 'SELECT * FROM files WHERE root_key=? AND file_id=? AND deleted_at IS NULL AND excluded_at IS NULL').get(rootKey(root),input.fileId);
  if (!row) fail('FILE_NOT_FOUND'); if(row.kind!=='file')fail('FILE_UNSUPPORTED');
  if(input.expectedRevision===undefined||input.expectedRevision!==row.revision)fail('FILE_REVISION_CHANGED');
  const filename=safePath(root,row.relative_path), stat=fs.statSync(filename,{bigint:true}), liveIdentity=identity(stat);
  if(!sameFilesystemIdentity(row.identity,liveIdentity)||signature(stat)!==row.signature)fail('FILE_REVISION_CHANGED');
  const content=readPinned(root,row.relative_path,stat);
  if(content.digest!==row.content_digest)fail('FILE_REVISION_CHANGED');
  const lines=content.text.split('\n'), line=Number.isSafeInteger(input.line)?input.line:1;
  if(line<1||line>lines.length)fail('INVALID_LINE');
  const from=Math.max(1,line-40),to=Math.min(lines.length,line+160);
  return { ...fileResult(root,row),filesystemIdentity:liveIdentity,filesystemSignature:row.signature,text:lines.slice(from-1,to).join('\n'),line,lineStart:from,lineEnd:to,totalLines:lines.length,truncated:from>1||to<lines.length };
}
async function resolveFile(input) {
  const root=input.roots[0];checkRoot(root);const key=rootKey(root);
  const lookup=()=>prepared(identities, 'SELECT * FROM files WHERE root_key=? AND file_id=? AND deleted_at IS NULL AND excluded_at IS NULL').get(key,input.fileId);
  let row=lookup();if(!row)fail('FILE_NOT_FOUND');
  let refresh=false,sameIdentityAtPath=false;
  try {const stat=fs.statSync(safePath(root,row.relative_path),{bigint:true});sameIdentityAtPath=sameFilesystemIdentity(row.identity,identity(stat));refresh=!sameIdentityAtPath||signature(stat)!==row.signature;
    if(!refresh&&row.content_digest)refresh=readPinned(root,row.relative_path,stat).digest!==row.content_digest;}
  catch {refresh=true;}
  if(refresh){if(coverage(root).status==='paused')fail('INDEX_PAUSED','Resume this root before reconciling a changed file identity.');await indexRoot(root,input.watch,sameIdentityAtPath?[row.relative_path]:undefined);row=lookup();if(!row)fail('FILE_NOT_FOUND');}
  if(row.kind!=='file')fail('FILE_UNSUPPORTED');
  const stat=fs.statSync(safePath(root,row.relative_path),{bigint:true}), liveIdentity=identity(stat);
  if(!sameFilesystemIdentity(row.identity,liveIdentity)||signature(stat)!==row.signature)fail('FILE_REVISION_CHANGED');
  if(!(Number(stat.mode)&0o444))fail('FILE_UNREADABLE');
  if(row.content_digest&&readPinned(root,row.relative_path,stat).digest!==row.content_digest)fail('FILE_REVISION_CHANGED');
  return {...fileResult(root,row),filesystemIdentity:liveIdentity,filesystemSignature:row.signature,identityVerified:true,observedAt:Date.now()};
}
async function handle(method,input,cancellation) {
  if (method==='ready')return {ready:true,sqlite:true,indexRecovered:indexRecovery,roots:prepared(identities, "SELECT space_id AS spaceId,root_id AS rootId FROM roots WHERE status<>'revoked' AND status<>'paused'").all(),pausedRoots:prepared(identities, "SELECT space_id AS spaceId,root_id AS rootId FROM roots WHERE status='paused'").all()};
  if (method==='index')return {coverage:await indexRoot(input.roots[0],input.watch,input.changedPaths,cancellation)};
  if (method==='search')return search(input,cancellation);
  if (method==='tree')return tree(input);
  if (method==='preview')return preview(input);
  if (method==='resolve')return resolveFile(input);
  if (method==='status') { const root=input.roots[0];checkRoot(root);return {coverage:coverage(root),rssBytes:process.memoryUsage().rss}; }
  if(method==='pause'){const key=input.spaceId+'\0'+input.rootId;watchers.get(key)?.close();watchers.delete(key);prepared(identities, "UPDATE roots SET status='paused' WHERE root_key=?").run(key);return {paused:true};}
  if (method==='invalidate') {
    const key=input.spaceId+'\0'+input.rootId; invalidated.add(key); watchers.get(key)?.close();watchers.delete(key);
    prepared(index, 'DELETE FROM contents WHERE root_key=?').run(key);
    prepared(identities, "UPDATE roots SET status='revoked' WHERE root_key=?").run(key);return {invalidated:true};
  }
  if(method==='close') {
    closing=true;for(const watcher of watchers.values())watcher.close();watchers.clear();
    await Promise.allSettled([...jobs.values()]);while(cancellations.size)await tick();identities.close();index.close();return {closed:true};
  }
  fail('INVALID_METHOD');
}
parentPort.on('message', ({id,method,input,cancellation}) => {
  Promise.resolve().then(()=>handle(method,input,cancellation)).then(result=>parentPort.postMessage({id,result}),error=>parentPort.postMessage({id,error:{code:error.code||'FILE_SERVICE_FAILED',message:error.message}}));
});
