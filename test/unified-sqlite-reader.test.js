'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { openSqliteReader } = require('../src/unified-sqlite-reader');
const { prepareUnifiedProfile, archiveUnifiedProfileOnClose, MARKER } = require('../src/unified-workspace-profile');
const { verifyArchive, restoreWorkspaceArchive } = require('../src/unified-workspace-recovery');
const { SCHEMA_VERSION } = require('../src/unified-workspace-store');
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sqlite-crash-')));
  const home = path.join(base, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, home, file: path.join(home, 'unified-workspace/workspace.db') };
}
function hotJournal(file, version = 1) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const child = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=2; PRAGMA user_version=${version}; CREATE TABLE facts(id INTEGER PRIMARY KEY, value INTEGER, padding BLOB)');
    db.exec('BEGIN'); const insert = db.prepare('INSERT INTO facts VALUES(?, 1, zeroblob(4096))');
    for(let i=0;i<200;i++)insert.run(i); db.exec('COMMIT');
    db.exec('BEGIN IMMEDIATE; UPDATE facts SET value=2; PRAGMA user_version=99');
    process.kill(process.pid, 'SIGKILL');
  `, file], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert(fs.statSync(file + '-journal').size > 512);
  let database;
  assert.throws(() => { database = new DatabaseSync(file, { readOnly: true }); database.prepare('PRAGMA user_version').get(); }, error => (error.errcode & 255) === 8);
  database?.close();
}
function bytes(file) {
  return ['', '-wal', '-journal'].map(suffix => {
    const f = file + suffix;
    return fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null;
  });
}
function committed(database, version = 1) {
  assert.equal(database.prepare('PRAGMA user_version').get().user_version, version);
  assert.equal(database.prepare('SELECT count(*) n FROM facts WHERE value=1').get().n, 200);
  assert.equal(database.prepare('SELECT count(*) n FROM facts WHERE value=2').get().n, 0);
}
test('hot rollback journal: private reader sees committed data and leaves all source bytes intact', t => {
  const { file } = fixture(t); hotJournal(file); const before = bytes(file);
  const reader = openSqliteReader(file);
  try { assert.equal(reader.privateRecovery, true); committed(reader.database); }
  finally { reader.close(); }
  assert.deepEqual(bytes(file), before);
});
test('existing profile restarts with a hot journal without recovering the original database', async t => {
  const { home, file } = fixture(t);
  fs.writeFileSync(path.join(home, 'bots.json'), '{}');
  await prepareUnifiedProfile({ home, isBoundaryHeld: () => true });
  hotJournal(file); const before = bytes(file);
  const restored = await prepareUnifiedProfile({ home, isBoundaryHeld: () => true });
  assert.equal(restored.status, 'existing'); assert.deepEqual(bytes(file), before);
});
test('first startup and shutdown archive hot journals into one consistent restorable database', async t => {
  const { base, home, file } = fixture(t); hotJournal(file); const before = bytes(file);
  const initial = await prepareUnifiedProfile({ home, isBoundaryHeld: () => true });
  assert.equal((await verifyArchive({ archiveDirectory: initial.marker.preUpgradeArchive })).valid, true);
  const end = await archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });
  const restored = await restoreWorkspaceArchive({ archiveDirectory: end.archiveDirectory, destination: path.join(base, 'restored') });
  const copy = path.join(restored.roots[0].path, 'unified-workspace/workspace.db');
  const db = new DatabaseSync(copy, { readOnly: true }); try { committed(db); } finally { db.close(); }
  assert.equal(fs.existsSync(copy + '-journal'), false);
  assert.deepEqual(bytes(file), before);
});
test('future committed schema still fails before profile writes, even with a hot journal', async t => {
  const { home, file } = fixture(t); hotJournal(file, SCHEMA_VERSION + 1); const before = bytes(file);
  await assert.rejects(prepareUnifiedProfile({ home, isBoundaryHeld: () => true }), { code: 'UW_PROFILE_SCHEMA_UNSUPPORTED' });
  assert.equal(fs.existsSync(path.join(home, MARKER)), false); assert.deepEqual(bytes(file), before);
});
test('recovery snapshot rejects linked journals instead of reading them as recovery data', t => {
  const { base, file } = fixture(t); hotJournal(file);
  const actual = path.join(base, 'journal'); fs.renameSync(file + '-journal', actual); fs.symlinkSync(actual, file + '-journal');
  assert.throws(() => openSqliteReader(file), { code: 'UNSAFE_PATH' });
});
test('super-journal references cannot escape the owned recovery snapshot', t => {
  const { base, file } = fixture(t); hotJournal(file);
  const external = path.join(base, 'external-super-journal');
  fs.writeFileSync(external, Buffer.from(file + '-journal\0'));
  const name = Buffer.from(external), trailer = Buffer.alloc(16);
  trailer.writeUInt32BE(name.length, 0);
  trailer.writeUInt32BE([...name].reduce((sum, byte) => sum + byte, 0), 4);
  Buffer.from('d9d505f920a163d7', 'hex').copy(trailer, 8);
  fs.appendFileSync(file + '-journal', Buffer.concat([name, trailer]));
  const before = bytes(file), originalExternal = fs.readFileSync(external);
  assert.throws(() => openSqliteReader(file), { code: 'SQLITE_SUPER_JOURNAL_UNSUPPORTED' });
  assert.deepEqual(bytes(file), before); assert.deepEqual(fs.readFileSync(external), originalExternal);
});
test('corrupt databases fail closed and are never repaired', t => {
  const { file } = fixture(t); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(4096, 65)); const before = bytes(file);
  assert.throws(() => openSqliteReader(file), error => error.errcode === 26);
  assert.deepEqual(bytes(file), before);
});
