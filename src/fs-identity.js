'use strict';

/**
 * Filesystem identity helpers with macOS APFS `st.dev` reboot-drift tolerance.
 * On macOS APFS, container/synthetic volume minor device numbers (`st.dev`) can
 * shift across OS reboots (e.g. `16777230 -> 16777232`) while inode (`st.ino`)
 * and creation timestamp (`birthtimeNs`) remain immutable for the same object.
 * Replacing a directory (`rename` + `mkdir`) assigns a new `st.ino` and a new
 * `birthtimeNs`, which still fails validation as expected.
 */

function filesystemIdentity(stat) {
  if (!stat) return '';
  return [stat.dev, stat.ino, stat.birthtimeNs || stat.birthtimeMs].join(':');
}

function parseFilesystemIdentity(value) {
  if (typeof value !== 'string' || !value) return null;
  const parts = value.split(':');
  if (parts.length !== 3) return null;
  const [dev, ino, birthtime] = parts;
  if (!/^\d+$/.test(dev) || !/^\d+$/.test(ino) || !/^\d+$/.test(birthtime)) return null;
  if (ino === '0' || birthtime.length < 13) return null;
  return { dev, ino, birthtime };
}

function sameFilesystemIdentity(saved, live, platform = process.platform) {
  if (typeof saved !== 'string' || typeof live !== 'string' || !saved || !live) return false;
  if (saved === live) return true;
  if (platform === 'darwin') {
    const a = parseFilesystemIdentity(saved);
    const b = parseFilesystemIdentity(live);
    return Boolean(a && b && a.ino === b.ino && a.birthtime === b.birthtime);
  }
  return false;
}

function sameDirectoryStat(savedRoot, liveStat, platform = process.platform) {
  if (!savedRoot || !liveStat) return false;
  if (typeof liveStat.isSymbolicLink === 'function' && liveStat.isSymbolicLink()) return false;
  if (typeof liveStat.isDirectory !== 'function' || !liveStat.isDirectory()) return false;
  if (savedRoot.ino == null || String(liveStat.ino) !== String(savedRoot.ino)) return false;
  if (savedRoot.birthtime != null && String(savedRoot.birthtime) !== '') {
    const liveBirth = liveStat.birthtimeNs || liveStat.birthtimeMs;
    if (String(liveBirth) !== String(savedRoot.birthtime)) return false;
  }
  if (platform !== 'darwin') {
    if (savedRoot.dev == null || String(liveStat.dev) !== String(savedRoot.dev)) return false;
  }
  return true;
}

module.exports = {
  filesystemIdentity,
  parseFilesystemIdentity,
  sameFilesystemIdentity,
  sameDirectoryStat
};
