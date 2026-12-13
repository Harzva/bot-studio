'use strict';

// Private owner recovery tooling. Host write fences are mandatory. This module
// never stops an App, acquires permission on its behalf, or deletes user data.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { openSqliteReader } = require('./unified-sqlite-reader');
// 单一真源：当前工作区 schema 窗口上界来自 store（冻结迁移链长度）。
const { SCHEMA_VERSION } = require('./unified-workspace-store');
const ARCHIVE_SCHEMA = 'openbot.workspace-archive/1';
const MIGRATION_SCHEMA = 'openbot.workspace-migration/1';
const METADATA_TYPES = new Set(['Space','BotInstanceRef','Project','WorkTask','Thread','Run','NativeSessionLink','RootBinding','FileRef','Relation','ActivityEvent','ContextSnapshot']);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function stable(value) {
  if (value === null || ['string','boolean'].includes(typeof value)) return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) fail('INVALID_ARGUMENT', 'Expected plain JSON data.');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
}
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function relative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') || path.isAbsolute(value) || value.split('/').some(part => !part || part === '.' || part === '..')) fail('UNSAFE_PATH', 'Expected a safe relative path.');
  return value;
}
function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) fail('UNSAFE_PATH', 'An explicit absolute path is required.');
  return path.resolve(value);
}
function within(parent, child) { return child === parent || child.startsWith(parent + path.sep); }
function noLinks(target, allowMissing = false) {
  target = absolute(target);
  const pieces = target.split(path.sep).filter(Boolean); let current = path.parse(target).root;
  for (let i = 0; i < pieces.length; i++) {
    current = path.join(current, pieces[i]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) { if (allowMissing && error.code === 'ENOENT' && i === pieces.length - 1) return null; throw error; }
    if (stat.isSymbolicLink() || (i < pieces.length - 1 && !stat.isDirectory())) fail('UNSAFE_PATH', 'Symlinks and non-directory ancestors are not supported.');
    if (i === pieces.length - 1) return stat;
  }
  return fs.lstatSync(target);
}
function ownedDirectory(target) {
  const stat = noLinks(target);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) fail('UNSAFE_PATH', 'Expected an owned directory.');
}
function newDestination(destination, sources = []) {
  destination = absolute(destination); ownedDirectory(path.dirname(destination));
  if (noLinks(destination, true)) fail('DESTINATION_EXISTS', 'Recovery never overwrites an existing path.');
  for (const source of sources) if (within(source, destination) || within(destination, source)) fail('UNSAFE_PATH', 'Source and destination cannot overlap.');
  return destination;
}
function syncDirectory(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function jsonRead(file) {
  const stat = noLinks(file); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) fail('INVALID_MANIFEST', 'Invalid recovery manifest.');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { fail('INVALID_MANIFEST', 'Recovery JSON is invalid; preserve it for inspection.'); }
}
function jsonWrite(file, value) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, stable(value) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file); syncDirectory(path.dirname(file));
}
async function hashFile(file) {
  const before = noLinks(file);
  if (!before.isFile() || before.nlink !== 1) fail('UNSAFE_PATH', 'Only unlinked regular files can be archived.');
  const fd = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const hash = crypto.createHash('sha256'); let size = 0;
  try {
    const opened = await fd.stat(); if (opened.dev !== before.dev || opened.ino !== before.ino) fail('SOURCE_CHANGED', 'Source identity changed while opening.');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) { const { bytesRead } = await fd.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); size += bytesRead; }
    const after = await fd.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || size !== after.size) fail('SOURCE_CHANGED', 'Source changed during hashing.');
  } finally { await fd.close(); }
  const afterPath = noLinks(file); if (afterPath.dev !== before.dev || afterPath.ino !== before.ino) fail('SOURCE_CHANGED', 'Source path changed while reading.');
  return { size, sha256: hash.digest('hex') };
}
function sqliteHeader(file) { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); const buffer = Buffer.alloc(16); try { return fs.readSync(fd, buffer, 0, 16, 0) === 16 && buffer.toString('binary') === 'SQLite format 3\0'; } finally { fs.closeSync(fd); } }
function selectedEntries(value) {
  if (!Array.isArray(value) || !value.length || value.some(name => typeof name !== 'string' || relative(name).includes('/')) || new Set(value).size !== value.length) fail('INVALID_ARGUMENT', 'includePaths must contain unique safe top-level names.');
  return [...value].sort();
}
function sourceConfig(sources) {
  if (!Array.isArray(sources) || !sources.length || sources.length > 100) fail('INVALID_ARGUMENT', 'Expected explicit source directories.');
  const names = new Set();
  const normalized = sources.map(source => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(source.name || '') || names.has(source.name)) fail('INVALID_ARGUMENT', 'Source names must be unique safe labels.'); names.add(source.name);
    const sourcePath = absolute(source.path); ownedDirectory(sourcePath);
    const includePaths = source.includePaths === undefined ? undefined : selectedEntries(source.includePaths);
    const sqlite = (source.sqlite || []).map(entry => {
      const relativePath = relative(entry.relativePath);
      if (!Array.isArray(entry.userVersions) || !entry.userVersions.length || entry.userVersions.some(version => !Number.isSafeInteger(version) || version < 0)) fail('INVALID_ARGUMENT', 'SQLite schema versions must be explicitly allowed.');
      return { relativePath, userVersions: [...new Set(entry.userVersions)].sort((a,b) => a-b) };
    });
    if (new Set(sqlite.map(entry => entry.relativePath)).size !== sqlite.length) fail('INVALID_ARGUMENT', 'Duplicate SQLite declaration.');
    if (includePaths && sqlite.some(entry => !includePaths.includes(entry.relativePath.split('/')[0]))) fail('INVALID_ARGUMENT', 'Declared SQLite files must be inside the selected entries.');
    if(source.excludeOrganizationLock!==undefined&&typeof source.excludeOrganizationLock!=='boolean')fail('INVALID_ARGUMENT','Invalid organization lock exclusion.');
    return { name: source.name, path: sourcePath, sqlite, ...(includePaths ? { includePaths } : {}), ...(source.excludeOrganizationLock?{excludeOrganizationLock:true}:{}) };
  });
  for (let i=0;i<normalized.length;i++) for(let j=i+1;j<normalized.length;j++) if(within(normalized[i].path,normalized[j].path)||within(normalized[j].path,normalized[i].path)) fail('UNSAFE_PATH','Source roots cannot overlap.');
  return normalized;
}
async function inventory(source) {
  const result = { directories: [], files: [] }, sql = new Map(source.sqlite.map(entry => [entry.relativePath,entry]));
  async function walk(dir, prefix = '') {
    ownedDirectory(dir);
    let names = fs.readdirSync(dir).sort();
    if (!prefix && source.includePaths) {
      if (source.includePaths.some(name => !names.includes(name))) fail('SOURCE_MISSING', 'An explicitly selected source entry is missing.');
      // The selected root database's WAL remains part of the consistency proof,
      // even though callers select only the database's authoritative filename.
      names = names.filter(name => source.includePaths.includes(name) || /-(?:wal|shm|journal)$/.test(name) && sql.has(name.replace(/-(?:wal|shm|journal)$/, '')));
    }
    for (const name of names) {
      const rel = prefix ? prefix + '/' + name : name; relative(rel);
      // These two fixed runtime lease files are not restorable business data.
      if(source.excludeOrganizationLock&&['.node-instance.lock','org-workspaces/.node-instance.lock'].includes(rel))continue;
      const file = path.join(dir,name), stat = noLinks(file);
      if (stat.isDirectory()) { result.directories.push(rel); await walk(file,rel); continue; }
      if (!stat.isFile() || stat.nlink !== 1) fail('UNSAFE_PATH','Special files and hardlinks are not supported.');
      // SHM is a transient lock/index, never application data. WAL is hashed for
      // fence consistency and merged into the backup by SQLite's backup API.
      const base = rel.replace(/-(?:wal|shm|journal)$/,'');
      if (base !== rel && sql.has(base)) { if (!rel.endsWith('-shm') && stat.size > 0) result.files.push({ relativePath:rel, kind:rel.endsWith('-wal')?'sqlite-wal':'sqlite-journal', ...(await hashFile(file)) }); continue; }
      const config = sql.get(rel), header = sqliteHeader(file);
      if (header && !config) fail('UNDECLARED_SQLITE','A SQLite file needs an explicit supported schema declaration.');
      if (config && !header) fail('INVALID_SQLITE','Declared SQLite file is not a SQLite database.');
      let userVersion;
      if (config) {
        const reader = openSqliteReader(file);
        try { userVersion = reader.database.prepare('PRAGMA user_version').get().user_version; if(!config.userVersions.includes(userVersion))fail('UNSUPPORTED_SCHEMA','SQLite source schema is outside the explicit supported window.'); }
        finally { reader.close(); }
      }
      result.files.push({ relativePath:rel, kind:config?'sqlite':'file', ...(config?{userVersion}:{}), ...(await hashFile(file)) });
    }
  }
  await walk(source.path);
  for(const entry of source.sqlite)if(!result.files.some(file=>file.relativePath===entry.relativePath))fail('INVALID_SQLITE','A declared SQLite source is missing.');
  return result;
}
async function fenced(withWriteFence, callback) {
  if(typeof withWriteFence!=='function')fail('HOST_WRITE_FENCE_REQUIRED','A host write-fence lease is required; a command-line flag cannot substitute for it.');
  let calls=0;
  const result=await withWriteFence(async lease=>{
    calls++;
    if(calls!==1||!lease||typeof lease.epoch!=='string'||!lease.epoch||typeof lease.assertHeld!=='function'||typeof lease.readState!=='function')fail('HOST_WRITE_FENCE_REQUIRED','Invalid host write-fence lease.');
    const assertHeld=()=>{if(lease.assertHeld()!==true)fail('FENCE_LOST','Host write fence is no longer held.');};
    assertHeld(); const state=await lease.readState();
    if(!state||state.epoch!==lease.epoch||!state.schemas||!state.revisions)fail('INVALID_FENCE_STATE','Host must attest source schema/revision/epoch.');
    stable(state);
    const value=await callback({lease,assertHeld,state:JSON.parse(stable(state))});
    assertHeld(); return value;
  });
  if(calls!==1)fail('HOST_WRITE_FENCE_REQUIRED','Host did not execute the fenced operation.');
  return result;
}
async function copyPrivate(source,destination) {
  await fsp.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
  const before=noLinks(source);
  if(!before.isFile()||before.nlink!==1)fail('UNSAFE_PATH','Only unlinked regular files can be archived.');
  const src=await fsp.open(source,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),out=await fsp.open(destination,'wx',0o600);
  const hash=crypto.createHash('sha256');let size=0;
  try {
    const opened=await src.stat();
    if(opened.dev!==before.dev||opened.ino!==before.ino)fail('SOURCE_CHANGED','Source identity changed while opening.');
    const buffer=Buffer.allocUnsafe(4*1024*1024);
    for(;;){const {bytesRead}=await src.read(buffer,0,buffer.length,null);if(!bytesRead)break;const chunk=buffer.subarray(0,bytesRead);hash.update(chunk);size+=bytesRead;let offset=0;while(offset<bytesRead){const {bytesWritten}=await out.write(buffer,offset,bytesRead-offset,null);if(!bytesWritten)fail('IO_ERROR','Incomplete archive write.');offset+=bytesWritten;}}
    await out.sync();
    const after=await src.stat();
    if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||size!==after.size)fail('SOURCE_CHANGED','Source changed during copy.');
  } finally {await src.close();await out.close();}
  const afterPath=noLinks(source);
  if(afterPath.dev!==before.dev||afterPath.ino!==before.ino)fail('SOURCE_CHANGED','Source path changed while copying.');
  return {size,sha256:hash.digest('hex')};
}
function syncTree(dir) { for(const entry of fs.readdirSync(dir,{withFileTypes:true}))if(entry.isDirectory())syncTree(path.join(dir,entry.name));syncDirectory(dir); }
async function createWorkspaceArchive({destination,sources,withWriteFence,kind='backup',migrationId=null,fault,onProgress}={}) {
  sources=sourceConfig(sources); destination=newDestination(destination,sources.map(source=>source.path));
  if(!['backup','post-upgrade'].includes(kind))fail('INVALID_ARGUMENT','Invalid archive kind.');
  return fenced(withWriteFence,async({lease,assertHeld,state})=>{
    const before=await Promise.all(sources.map(inventory)); assertHeld();
    const totalFiles=before.reduce((sum,item)=>sum+item.files.filter(entry=>entry.kind!=='sqlite-wal'&&entry.kind!=='sqlite-journal').length,0);
    const totalBytes=before.reduce((sum,item)=>sum+item.files.filter(entry=>entry.kind!=='sqlite-wal'&&entry.kind!=='sqlite-journal').reduce((bytes,entry)=>bytes+(entry.size||0),0),0);
    let processedFiles=0,processedBytes=0,lastProgressAt=0;
    const progress=(phase,extra={})=>{
      if(typeof onProgress!=='function')return;
      try{onProgress({phase,processedFiles,totalFiles,processedBytes,totalBytes,...extra});}catch(_){}
    };
    progress('archiving');
    const stage=path.join(path.dirname(destination),'.'+path.basename(destination)+'.stage-'+crypto.randomUUID());fs.mkdirSync(stage,{mode:0o700});
    const manifest={schema:ARCHIVE_SCHEMA,archiveId:crypto.randomUUID(),kind,migrationId,createdAt:new Date().toISOString(),sourceState:state,sources:sources.map(source=>({...source})),directories:['data'],files:[]};
    fs.mkdirSync(path.join(stage,'data'),{mode:0o700});
    try {
      for(let i=0;i<sources.length;i++) {
        const source=sources[i],prefix='data/'+source.name;fs.mkdirSync(path.join(stage,prefix),{mode:0o700});manifest.directories.push(prefix);
        for(const directory of before[i].directories){const rel=prefix+'/'+directory;fs.mkdirSync(path.join(stage,rel),{recursive:true,mode:0o700});manifest.directories.push(rel);}
        for(const entry of before[i].files){
          if(entry.kind==='sqlite-wal'||entry.kind==='sqlite-journal')continue;assertHeld();
          const rel=prefix+'/'+entry.relativePath,from=path.join(source.path,entry.relativePath),to=path.join(stage,rel);
          if(fault)await fault({phase:'before-copy',relativePath:rel});
          let fileDigest;
          if(entry.kind==='sqlite'){
            const reader=openSqliteReader(from);
            try{await backup(reader.database,to);}finally{reader.close();}
            fs.chmodSync(to,0o600);const fd=fs.openSync(to,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            const check=new DatabaseSync(to,{readOnly:true});try{if(check.prepare('PRAGMA quick_check').get().quick_check!=='ok')fail('INVALID_SQLITE','SQLite backup verification failed.');}finally{check.close();}
            // Read-only validation may materialize empty WAL/SHM for WAL-mode
            // archives; checkpoint the private copy and remove only its sidecars.
            const archived=new DatabaseSync(to);try{const row=archived.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();if(row.busy)fail('SQLITE_BUSY','Private SQLite snapshot checkpoint failed.');archived.exec('PRAGMA journal_mode=DELETE');}finally{archived.close();}
            fileDigest=await hashFile(to);
          }else fileDigest=await copyPrivate(from,to);
          manifest.files.push({path:rel,kind:entry.kind,...(entry.kind==='sqlite'?{userVersion:entry.userVersion}:{}),...fileDigest});
          processedFiles+=1;processedBytes+=fileDigest.size||0;
          if(processedFiles===totalFiles||processedFiles%32===0||Date.now()-lastProgressAt>=150){lastProgressAt=Date.now();progress('archiving');}
          if(fault)await fault({phase:'after-copy',relativePath:rel});
        }
      }
      assertHeld();progress('verifying',{processedFiles:totalFiles,processedBytes:totalBytes});
      const after=await Promise.all(sources.map(inventory)),stateAfter=await lease.readState();assertHeld();
      if(stable(before)!==stable(after)||stable(state)!==stable(stateAfter))fail('SOURCE_CHANGED','Source files, WAL, schema, revision or epoch changed during backup.');
      manifest.directories.sort();manifest.files.sort((a,b)=>a.path.localeCompare(b.path));
      jsonWrite(path.join(stage,'manifest.json'),manifest);
      await verifyArchive({archiveDirectory:stage,onProgress});syncTree(stage);
      if(fault)await fault({phase:'before-publish'});assertHeld();
      if(noLinks(destination,true))fail('DESTINATION_EXISTS','Recovery never overwrites an existing path.');
      progress('publishing',{processedFiles:totalFiles,processedBytes:totalBytes});
      fs.renameSync(stage,destination);syncDirectory(path.dirname(destination));return {archiveDirectory:destination,archiveId:manifest.archiveId,kind,files:manifest.files.length,bytes:manifest.files.reduce((sum,file)=>sum+file.size,0),manifestSha256:sha(fs.readFileSync(path.join(destination,'manifest.json')))};
    }catch(error){error.stageDirectory=stage;try{jsonWrite(path.join(stage,'failure.json'),{schema:'openbot.recovery-failure/1',code:error.code||'IO_ERROR',at:new Date().toISOString(),state:'incomplete_not_publishable'});}catch(_){}throw error;}
  });
}
function manifestAt(archiveDirectory) {
  archiveDirectory=absolute(archiveDirectory);ownedDirectory(archiveDirectory);
  if(fs.statSync(archiveDirectory).mode&0o077)fail('INVALID_ARCHIVE','Archive directory must remain private.');
  if(noLinks(path.join(archiveDirectory,'manifest.json')).mode&0o077)fail('INVALID_ARCHIVE','Archive manifest must remain private.');
  const manifest=jsonRead(path.join(archiveDirectory,'manifest.json'));
  if(manifest.schema!==ARCHIVE_SCHEMA)fail('UNSUPPORTED_SCHEMA','Unsupported archive schema.');
  if(!Array.isArray(manifest.files)||!Array.isArray(manifest.directories)||!Array.isArray(manifest.sources)||!manifest.sourceState)fail('INVALID_MANIFEST','Incomplete archive manifest.');
  const names=new Set();for(const source of manifest.sources){if(!source||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(source.name||'')||names.has(source.name))fail('INVALID_MANIFEST','Invalid archive source.');names.add(source.name);if(source.includePaths!==undefined)selectedEntries(source.includePaths);}
  const paths=new Set(['manifest.json']);
  for(const directory of manifest.directories){relative(directory);if(paths.has(directory))fail('INVALID_MANIFEST','Duplicate archive path.');paths.add(directory);}
  for(const file of manifest.files){relative(file.path);if(paths.has(file.path)||!['file','sqlite'].includes(file.kind)||!Number.isSafeInteger(file.size)||file.size<0||!/^[a-f0-9]{64}$/.test(file.sha256))fail('INVALID_MANIFEST','Invalid archive file record.');paths.add(file.path);}
  return {archiveDirectory,manifest,paths};
}
async function verifyArchive({archiveDirectory,onProgress}={}) {
  const loaded=manifestAt(archiveDirectory),{manifest,paths}=loaded;archiveDirectory=loaded.archiveDirectory;
  const totalFiles=manifest.files.length,totalBytes=manifest.files.reduce((sum,file)=>sum+file.size,0);
  let processedFiles=0,processedBytes=0,lastProgressAt=0;
  const progress=()=>{
    if(typeof onProgress!=='function')return;
    const now=Date.now();
    if(processedFiles!==0&&processedFiles!==totalFiles&&now-lastProgressAt<150)return;
    lastProgressAt=now;
    try{onProgress({phase:'verifying',processedFiles,totalFiles,processedBytes,totalBytes});}catch(_){/* Progress is advisory. */}
  };
  progress();
  for(const directory of manifest.directories){const stat=noLinks(path.join(archiveDirectory,directory));if(!stat.isDirectory()||(stat.mode&0o077))fail('INVALID_ARCHIVE','Archive directories must remain private.');}
  for(const file of manifest.files){const target=path.join(archiveDirectory,file.path),stat=noLinks(target);if(stat.mode&0o077)fail('INVALID_ARCHIVE','Archive files must remain private.');const actual=await hashFile(target);if(actual.size!==file.size||actual.sha256!==file.sha256)fail('DIGEST_MISMATCH','Archive content does not match its manifest.');processedFiles+=1;processedBytes+=actual.size;progress();}
  function unexpected(dir,prefix=''){for(const name of fs.readdirSync(dir)){const rel=prefix?prefix+'/'+name:name;if(!paths.has(rel))fail('INVALID_ARCHIVE','Unlisted content exists in archive.');const stat=noLinks(path.join(dir,name));if(stat.isDirectory())unexpected(path.join(dir,name),rel);}}
  unexpected(archiveDirectory);
  return {valid:true,schema:manifest.schema,archiveId:manifest.archiveId,kind:manifest.kind,files:manifest.files.length,bytes:manifest.files.reduce((sum,file)=>sum+file.size,0),manifestSha256:sha(fs.readFileSync(path.join(archiveDirectory,'manifest.json')))};
}
async function inspectArchive(options={}) {const verified=await verifyArchive(options),{manifest}=manifestAt(options.archiveDirectory);return {...verified,createdAt:manifest.createdAt,sourceCount:manifest.sources.length,sqliteCount:manifest.files.filter(file=>file.kind==='sqlite').length,sourceSchemaVersions:Object.values(manifest.sourceState.schemas),sourceRevisionCount:Object.keys(manifest.sourceState.revisions).length,epochDigest:sha(manifest.sourceState.epoch)};}
async function restoreWorkspaceArchive({archiveDirectory,destination,fault}={}) {
  await verifyArchive({archiveDirectory});const {manifest}=manifestAt(archiveDirectory);destination=newDestination(destination,[absolute(archiveDirectory)]);
  const stage=path.join(path.dirname(destination),'.'+path.basename(destination)+'.restore-'+crypto.randomUUID());fs.mkdirSync(stage,{mode:0o700});
  try{
    // Keep the archive's named data roots and manifest, so old/new profiles are
    // never accidentally flattened together or handed to the wrong binary.
    for(const directory of manifest.directories)fs.mkdirSync(path.join(stage,directory),{recursive:true,mode:0o700});
    for(const file of manifest.files){if(fault)await fault({phase:'before-copy',relativePath:file.path});await copyPrivate(path.join(archiveDirectory,file.path),path.join(stage,file.path));}
    jsonWrite(path.join(stage,'manifest.json'),manifest);await verifyArchive({archiveDirectory:stage});await verifyArchive({archiveDirectory});syncTree(stage);
    if(fault)await fault({phase:'before-publish'});if(noLinks(destination,true))fail('DESTINATION_EXISTS','Recovery never overwrites an existing path.');
    fs.renameSync(stage,destination);syncDirectory(path.dirname(destination));return {destination,archiveId:manifest.archiveId,restored:true,roots:manifest.sources.map(source=>({name:source.name,path:path.join(destination,'data',source.name)}))};
  }catch(error){error.stageDirectory=stage;throw error;}
}
async function readArchiveFile({archiveDirectory,relativePath,authorize,maxBytes=16*1024*1024,fault}={}) {
  relative(relativePath);if(typeof authorize!=='function'||authorize({relativePath,action:'owner-recovery-read'})!==true)fail('ACCESS_DENIED','Private archive access requires explicit owner authorization.');
  const {manifest}=manifestAt(archiveDirectory),entry=manifest.files.find(file=>file.path===relativePath);if(!entry)fail('NOT_FOUND','Archive file is unavailable.');
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0||entry.size>maxBytes)fail('LIMIT_EXCEEDED','Use a private restore for large archive files.');
  const target=path.join(archiveDirectory,relativePath),before=noLinks(target);
  if(!before.isFile()||before.nlink!==1)fail('UNSAFE_PATH','Archive read requires an unlinked regular file.');
  const fd=await fsp.open(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const opened=await fd.stat();if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size>maxBytes)fail('SOURCE_CHANGED','Archive path changed while opening.');
    if(fault)await fault({phase:'after-open'});
    const data=await fd.readFile(),after=await fd.stat(),current=noLinks(target);
    if(after.dev!==before.dev||after.ino!==before.ino||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||current.dev!==before.dev||current.ino!==before.ino)fail('SOURCE_CHANGED','Archive changed during its pinned read.');
    if(data.length!==entry.size||sha(data)!==entry.sha256)fail('DIGEST_MISMATCH','Archive file failed verification.');
    return data;
  }finally{await fd.close();}
}
async function readArchiveMetadata({archiveDirectory,relativePath,spaceId,type,authorize}={}) {
  if(!METADATA_TYPES.has(type)||typeof spaceId!=='string')fail('INVALID_ARGUMENT','Explicit metadata space and type are required.');
  if(typeof authorize!=='function'||authorize({spaceId,type,action:'owner-recovery-read'})!==true)fail('ACCESS_DENIED','Private metadata access requires explicit owner authorization.');
  const data=await readArchiveFile({archiveDirectory,relativePath,authorize:()=>true,maxBytes:512*1024*1024});
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-archive-view-'));const file=path.join(temporary,'view.db');let database;
  try{fs.writeFileSync(file,data,{mode:0o600});database=new DatabaseSync(file,{readOnly:true});const viewerVersion=database.prepare('PRAGMA user_version').get().user_version;if(viewerVersion<1||viewerVersion>SCHEMA_VERSION)fail('UNSUPPORTED_SCHEMA','Metadata viewer supports workspace schemas 1 through '+SCHEMA_VERSION+'.');return database.prepare('SELECT body FROM entities WHERE space_id=? AND type=? ORDER BY id').all(spaceId,type).map(row=>JSON.parse(row.body)).filter(entity=>authorize({spaceId,type,ref:{type,id:entity.id},action:'owner-recovery-read'})===true);}
  finally{database?.close();fs.rmSync(temporary,{recursive:true,force:true});}
}
async function migrateWorkspaceSidecar({source,sqlite=[],destination,migrationId,sourceSchema,supportedSourceSchemas,targetSchemaVersion=SCHEMA_VERSION,withWriteFence,project,fault}={}) {
  const sources=sourceConfig([{name:'legacy',path:source,sqlite}]);destination=absolute(destination);ownedDirectory(path.dirname(destination));
  if(within(sources[0].path,destination)||within(destination,sources[0].path))fail('UNSAFE_PATH','Sidecar migration must use a separate directory.');
  if(typeof migrationId!=='string'||!migrationId||migrationId.length>200||!Array.isArray(supportedSourceSchemas)||!supportedSourceSchemas.includes(sourceSchema)||!Number.isSafeInteger(targetSchemaVersion)||targetSchemaVersion<1||targetSchemaVersion>SCHEMA_VERSION)fail('UNSUPPORTED_SCHEMA','Migration schema is outside the supported window.');
  if(typeof project!=='function')fail('INVALID_ARGUMENT','The authoritative host projection callback is required.');
  const request={migrationId,source:sources[0],sourceSchema,targetSchemaVersion},requestDigest=sha(stable(request));
  return fenced(withWriteFence,async({lease,assertHeld,state})=>{
    const before=await inventory(sources[0]),sourceDigest=sha(stable(before));
    if(noLinks(destination,true)){
      const completed=jsonRead(path.join(destination,'migration.json'));
      if(completed.schema!==MIGRATION_SCHEMA||completed.status!=='complete'||completed.requestDigest!==requestDigest||completed.sourceDigest!==sourceDigest)fail('MIGRATION_CONFLICT','Existing destination belongs to another migration or source revision.');
      function validateExisting(dir){for(const entry of fs.readdirSync(dir)){const target=path.join(dir,entry),stat=noLinks(target);if(stat.isDirectory())validateExisting(target);else{if(!stat.isFile()||stat.nlink!==1)fail('UNSAFE_PATH','Unsafe existing sidecar.');if(sqliteHeader(target)){const database=new DatabaseSync(target,{readOnly:true});try{const existingVersion=database.prepare('PRAGMA user_version').get().user_version;if(entry==='workspace.db'&&existingVersion!==targetSchemaVersion)fail('UNSUPPORTED_SCHEMA','Existing workspace schema must match the declared target.');if(existingVersion>targetSchemaVersion)fail('UNSUPPORTED_SCHEMA','Existing sidecar needs a newer runtime.');}finally{database.close();}}}}}
      validateExisting(path.join(destination,'metadata'));
      return {destination,migrationId,replayed:true,checkpoint:completed.checkpoint};
    }
    const stage=path.join(path.dirname(destination),'.'+path.basename(destination)+'.migration-'+sha(migrationId).slice(0,20));let journal;
    if(noLinks(stage,true)){
      ownedDirectory(stage);journal=jsonRead(path.join(stage,'migration.json'));
      if(journal.schema!==MIGRATION_SCHEMA||journal.requestDigest!==requestDigest||journal.sourceDigest!==sourceDigest)fail('MIGRATION_CONFLICT','Interrupted migration source or request changed.');
    }else{fs.mkdirSync(stage,{mode:0o700});fs.mkdirSync(path.join(stage,'metadata'),{mode:0o700});journal={schema:MIGRATION_SCHEMA,requestDigest,sourceDigest,migrationId,sourceSchema,targetSchemaVersion,sourceState:state,status:'running',checkpoint:null,createdAt:new Date().toISOString()};jsonWrite(path.join(stage,'migration.json'),journal);}
    const checkpoint=async value=>{assertHeld();stable(value);journal={...journal,status:'running',checkpoint:value,updatedAt:new Date().toISOString()};jsonWrite(path.join(stage,'migration.json'),journal);if(fault)await fault({phase:'checkpoint',checkpoint:value});};
    try{
      await project({sourceDirectory:sources[0].path,sidecarDirectory:path.join(stage,'metadata'),migrationId,sourceState:state,previousCheckpoint:journal.checkpoint,checkpoint});
      assertHeld();if(sha(stable(await inventory(sources[0])))!==sourceDigest||stable(await lease.readState())!==stable(state))fail('SOURCE_CHANGED','Authoritative source changed during sidecar projection.');
      // The callback owns IDs and projections. It must close all SQLite handles
      // before returning; new unknown schemas and symlinks are refused here.
      function checkNew(dir){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const target=path.join(dir,entry.name),stat=noLinks(target);if(stat.isDirectory()){fs.chmodSync(target,0o700);checkNew(target);}else{fs.chmodSync(target,0o600);if(!stat.isFile()||stat.nlink!==1)fail('UNSAFE_PATH','Unsafe sidecar object.');const fileFd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fileFd);}finally{fs.closeSync(fileFd);}if(sqliteHeader(target)){const db=new DatabaseSync(target);try{const projectedVersion=db.prepare('PRAGMA user_version').get().user_version;if(entry.name==='workspace.db'&&projectedVersion!==targetSchemaVersion)fail('UNSUPPORTED_SCHEMA','Projection workspace schema must match the declared target.');if(projectedVersion>targetSchemaVersion)fail('UNSUPPORTED_SCHEMA','Projection created an unsupported future schema.');const result=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();if(result.busy)fail('SQLITE_BUSY','Projection must close SQLite before commit.');}finally{db.close();}}}}}
      checkNew(path.join(stage,'metadata'));journal={...journal,status:'complete',completedAt:new Date().toISOString()};jsonWrite(path.join(stage,'migration.json'),journal);syncTree(stage);if(fault)await fault({phase:'before-publish'});assertHeld();
      if(noLinks(destination,true))fail('DESTINATION_EXISTS','Migration never overwrites existing metadata.');fs.renameSync(stage,destination);syncDirectory(path.dirname(destination));
      return {destination,migrationId,replayed:false,checkpoint:journal.checkpoint};
    }catch(error){try{jsonWrite(path.join(stage,'migration.json'),{...journal,status:'interrupted',errorCode:error.code||'PROJECTION_FAILED',updatedAt:new Date().toISOString()});}catch(_){}error.stageDirectory=stage;throw error;}
  });
}
module.exports={ARCHIVE_SCHEMA,MIGRATION_SCHEMA,createWorkspaceArchive,inspectArchive,verifyArchive,restoreWorkspaceArchive,readArchiveFile,readArchiveMetadata,migrateWorkspaceSidecar};
