'use strict';
// SQLite may need rollback/WAL recovery after a crash even for a schema read.
// Never recover the user's database in a preflight reader. Recover an owned,
// byte-checked private copy instead; callers retain their original write fence.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const suffixes = ['', '-wal', '-journal'];
const fail = code => { throw Object.assign(new Error(code), { code }); };
function rejectSuperJournal(file) {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, tail = Buffer.alloc(8);
    // SQLite super-journals can name files outside this private directory.
    // Refuse the trailer conservatively, even if its checksum is malformed.
    if (size >= 16 && fs.readSync(fd, tail, 0, 8, size - 8) === 8 &&
        tail.equals(Buffer.from('d9d505f920a163d7', 'hex'))) fail('SQLITE_SUPER_JOURNAL_UNSUPPORTED');
  } finally { fs.closeSync(fd); }
}
function readFile(file, destination) {
  let before;
  try { before = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) fail('UNSAFE_PATH');
  const input = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let output;
  try {
    const opened = fs.fstatSync(input);
    if (opened.dev !== before.dev || opened.ino !== before.ino) fail('SOURCE_CHANGED');
    if (destination) output = fs.openSync(destination, 'wx', 0o600);
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(input, buffer, 0, buffer.length, null); if (!n) break;
      hash.update(buffer.subarray(0, n));
      if (output !== undefined) for (let offset = 0; offset < n;) {
        const written = fs.writeSync(output, buffer, offset, n - offset); if (!written) fail('IO_ERROR'); offset += written;
      }
    }
    const after = fs.lstatSync(file), final = fs.fstatSync(input);
    for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'nlink']) {
      if (before[key] !== after[key] || before[key] !== final[key]) fail('SOURCE_CHANGED');
    }
    return { dev: before.dev, ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, sha256: hash.digest('hex') };
  } finally { fs.closeSync(input); if (output !== undefined) fs.closeSync(output); }
}
function openSqliteReader(file) {
  let database;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    database.prepare('PRAGMA user_version').get();
    return { database, privateRecovery: false, close() { database.close(); } };
  } catch (error) {
    database?.close(); database = null;
    // Do not convert corruption, locking, schema or permission failures into a
    // broad repair attempt. Only WAL recovery / rollback-required errors qualify.
    if (![264, 776].includes(error.errcode)) throw error;
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sqlite-reader-'));
  fs.chmodSync(temporary, 0o700);
  let closed = false;
  const close = () => { if (closed) return; closed = true; try { database?.close(); } finally { fs.rmSync(temporary, { recursive: true, force: true }); } };
  try {
    const copied = path.join(temporary, 'snapshot.sqlite');
    const before = suffixes.map(suffix => readFile(file + suffix, copied + suffix));
    if (!before[0]) fail('SOURCE_MISSING');
    rejectSuperJournal(copied + '-journal');
    database = new DatabaseSync(copied);
    database.prepare('PRAGMA user_version').get();
    if (database.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('INVALID_SQLITE');
    const after = suffixes.map(suffix => readFile(file + suffix));
    if (JSON.stringify(before) !== JSON.stringify(after)) fail('SOURCE_CHANGED');
    return { database, privateRecovery: true, close };
  } catch (error) { close(); throw error; }
}
module.exports = { openSqliteReader };
