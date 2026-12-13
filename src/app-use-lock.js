'use strict';

const fs = require('node:fs');
const os = require('node:os');

function assertPrivateStorageNode(targetPath, directory = false, coded) {
  const info = fs.lstatSync(targetPath);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
      (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw coded('APP_USE_STORAGE_NOT_PRIVATE');
  }
}

function acquireExclusivePidLock({ lockPath, nonce, coded, positive, assertPrivate = assertPrivateStorageNode }) {
  // Serialize stale-PID repair, never guess a foreign owner.
  const guard = lockPath + '.recovering';
  let guardFd;
  try { guardFd = fs.openSync(guard, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw coded('APP_USE_LOCK_RECOVERY_REQUIRED'); throw error; }
  try {
    fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, host: os.hostname() }));
    fs.fsyncSync(guardFd);
    if (fs.existsSync(lockPath)) {
      assertPrivate(lockPath, false, coded);
      let prior;
      try { prior = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { throw coded('APP_USE_LOCKED'); }
      if (prior.host !== os.hostname() || !positive(prior.pid)) throw coded('APP_USE_LOCKED');
      try { process.kill(prior.pid, 0); throw coded('APP_USE_LOCKED'); }
      catch (error) { if (error.code !== 'ESRCH') throw coded('APP_USE_LOCKED'); }
      fs.unlinkSync(lockPath);
    }
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce })); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } finally { fs.closeSync(guardFd); fs.unlinkSync(guard); }
}

module.exports = { assertPrivateStorageNode, acquireExclusivePidLock };
