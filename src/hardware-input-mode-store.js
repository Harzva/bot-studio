'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const MODES = new Set(['off', 'usb-display', 'ptt']);
const fail = code => Object.assign(new Error(code), { code });
// Contains only a local mode enum, never drafts, identities or pairing secrets.
class HardwareInputModeStore {
  constructor(dir) { this.dir = dir; this.file = path.join(dir, 'hardware-input-mode.json'); }
  check(stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 || (stat.mode & 0o077) ||
      typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw fail('HARDWARE_MODE_PRIVATE');
  }
  read() {
    let fd, observed = false;
    try {
      const before = fs.lstatSync(this.file); observed = true; this.check(before);
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const actual = fs.fstatSync(fd); this.check(actual);
      if (actual.dev !== before.dev || actual.ino !== before.ino) throw fail('HARDWARE_MODE_CHANGED');
      const bytes = Buffer.alloc(1025);
      const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (length > 1024) throw fail('HARDWARE_MODE_INVALID');
      const text = bytes.toString('utf8', 0, length);
      const value = JSON.parse(text);
      if (!value || Object.keys(value).length !== 2 || value.schemaVersion !== 1 || !MODES.has(value.mode)) throw fail('HARDWARE_MODE_INVALID');
      return value.mode;
    } catch (cause) {
      if (cause.code === 'ENOENT' && !observed) return null; // Only initial absence retains legacy startup.
      if (cause.code?.startsWith('HARDWARE_MODE_')) throw cause;
      throw fail('HARDWARE_MODE_INVALID');
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  save(mode) {
    if (!MODES.has(mode)) throw fail('HARDWARE_MODE_INVALID');
    // Refuse unsafe existing paths instead of following/replacing a link.
    try { this.check(fs.lstatSync(this.file)); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    const dirStat = fs.lstatSync(this.dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw fail('HARDWARE_MODE_PRIVATE');
    const temp = path.join(this.dir, '.hardware-input-mode-' + randomUUID() + '.tmp');
    let fd;
    try {
      fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify({ schemaVersion: 1, mode }) + '\n'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, this.file);
      const dirFd = fs.openSync(this.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    }
    return mode;
  }
}
module.exports = { HardwareInputModeStore };
