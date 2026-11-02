'use strict';
const fs = require('node:fs/promises');
const constants = require('node:fs').constants;
const path = require('node:path');
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
function checkFile(s) {
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o077) || s.size > 1024) throw new Error('unsafe-fault-marker');
}
async function directory(dir) {
  try { await fs.lstat(dir); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const parent = path.dirname(dir);
    if (await fs.realpath(parent) !== parent || !(await fs.lstat(parent)).isDirectory()) throw new Error('unsafe-directory');
    try { await fs.mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) || await fs.realpath(dir) !== dir) throw new Error('unsafe-directory');
  return s;
}
// Small asynchronous write-through fallback, independent of the failed writer.
// It uses exactly the ledger's exclusive fault format; it never loads a ledger
// or overwrites, follows, renames or deletes another owner's marker.
async function persistActivityFault(dir, reason, at = Date.now()) {
  let fd, dfd;
  try {
    dir = path.resolve(dir);
    const beforeDir = await directory(dir);
    const file = path.join(dir, 'bot-activity.json.fault');
    let created = false;
    try { fd = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const s = await fs.lstat(file); checkFile(s);
      fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!same(s, await fd.stat())) throw new Error('fault-marker-changed');
      const raw = JSON.parse(await fd.readFile('utf8'));
      if (Object.keys(raw).sort().join(',') !== 'reason,start' || !Number.isSafeInteger(raw.start) || raw.start < 0 || raw.start > 8640000000000000 || typeof raw.reason !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/.test(raw.reason)) throw new Error('corrupt-fault-marker');
    }
    if (created) await fd.writeFile(JSON.stringify({ start: Math.max(0, at - 1), reason }));
    await fd.sync();
    const held = await fd.stat(); checkFile(held);
    if (!same(held, await fs.lstat(file))) throw new Error('fault-marker-changed');
    const afterDir = await directory(dir);
    if (beforeDir.dev !== afterDir.dev || beforeDir.ino !== afterDir.ino) throw new Error('directory-changed');
    dfd = await fs.open(dir, constants.O_RDONLY); await dfd.sync();
    if (!same(held, await fs.lstat(file))) throw new Error('fault-marker-changed');
    return { status: 'persisted' };
  } catch (error) { return { status: 'unavailable', reason: error.code || error.message || 'fault-persistence-failed' }; }
  finally { if (fd) await fd.close().catch(() => {}); if (dfd) await dfd.close().catch(() => {}); }
}
module.exports = { persistActivityFault };
