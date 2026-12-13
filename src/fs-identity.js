'use strict';

/**
 * Filesystem identity helpers with macOS APFS `st.dev` reboot-drift tolerance.
 * On macOS APFS, container/synthetic volume minor device numbers (`st.dev`) can
 * shift across OS reboots (e.g. `16777230 -> 16777232`) while inode (`st.ino`)
 * and creation timestamp (`birthtimeNs`) remain immutable for the same object.
 * Replacing a directory (`rename` + `mkdir`) assigns a new `st.ino` and a new
 * `birthtimeNs`, which still fails validation as expected.
 */

function parseBirthtime(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (/^\d{16,}$/.test(raw)) {
    const ns = BigInt(raw);
    if (ns <= 0n) return null;
    return { kind: 'ns', raw, ns, msInt: ns / 1000000n };
  }
  if (/^\d{13,15}(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return null;
    const dotIdx = raw.indexOf('.');
    const intPart = dotIdx >= 0 ? raw.slice(0, dotIdx) : raw;
    return { kind: 'ms', raw, hasFraction: dotIdx >= 0, msNum: num, msInt: BigInt(intPart) };
  }
  return null;
}

function sameBirthtime(aRaw, bRaw) {
  if (typeof aRaw !== 'string' || typeof bRaw !== 'string' || !aRaw || !bRaw) return false;
  if (aRaw === bRaw) return true;
  const a = parseBirthtime(aRaw);
  const b = parseBirthtime(bRaw);
  if (!a || !b) return false;
  // Two nanosecond timestamps must match verbatim so even +1n tampering fails.
  if (a.kind === 'ns' && b.kind === 'ns') return a.raw === b.raw;
  // Two legacy ms timestamps: require exact float match when both have decimals;
  // allow integer-ms floor/IEEE-754 boundary rounding only when crossing int vs float.
  if (a.kind === 'ms' && b.kind === 'ms') {
    if (a.hasFraction && b.hasFraction) return a.raw === b.raw;
    return Math.abs(a.msNum - b.msNum) < 1;
  }
  const nsRec = a.kind === 'ns' ? a : b;
  const msRec = a.kind === 'ms' ? a : b;
  if (msRec.hasFraction) {
    // IEEE-754 double has ~0.0005ms ULP around 1.8e12ms; <=0.002ms covers boundary rounding
    // while still rejecting any 1ms+ replacement or forged timestamp.
    const nsAsMs = Number(nsRec.ns) / 1e6;
    return Math.abs(nsAsMs - msRec.msNum) <= 0.002;
  }
  // Integer ms (e.g. BigIntStats.birthtimeMs = ns / 1e6, or float rounded at .999999ms).
  if (msRec.msInt === nsRec.msInt) return true;
  return (nsRec.ns % 1000000n) >= 999000n && msRec.msInt === nsRec.msInt + 1n;
}

function filesystemIdentity(stat) {
  if (!stat) return '';
  return [stat.dev, stat.ino, stat.birthtimeNs || stat.birthtimeMs].join(':');
}

function parseFilesystemIdentity(value) {
  if (typeof value !== 'string' || !value) return null;
  const parts = value.split(':');
  if (parts.length !== 3) return null;
  const [dev, ino, birthtime] = parts;
  if (!/^\d+$/.test(dev) || !/^\d+$/.test(ino) || !parseBirthtime(birthtime)) return null;
  if (ino === '0') return null;
  return { dev, ino, birthtime };
}

function sameFilesystemIdentity(saved, live, platform = process.platform) {
  if (typeof saved !== 'string' || typeof live !== 'string' || !saved || !live) return false;
  if (saved === live) return true;
  const a = parseFilesystemIdentity(saved);
  const b = parseFilesystemIdentity(live);
  if (!a || !b || a.ino !== b.ino || !sameBirthtime(a.birthtime, b.birthtime)) return false;
  if (platform === 'darwin') return true;
  return a.dev === b.dev;
}

function sameDirectoryStat(savedRoot, liveStat, platform = process.platform) {
  if (!savedRoot || !liveStat) return false;
  if (typeof liveStat.isSymbolicLink === 'function' && liveStat.isSymbolicLink()) return false;
  if (typeof liveStat.isDirectory !== 'function' || !liveStat.isDirectory()) return false;
  const savedIno = savedRoot.ino == null ? '' : String(savedRoot.ino);
  if (!/^\d+$/.test(savedIno) || savedIno === '0' || String(liveStat.ino) !== savedIno) return false;
  if (savedRoot.birthtime != null && String(savedRoot.birthtime) !== '') {
    const liveBirth = liveStat.birthtimeNs || liveStat.birthtimeMs;
    if (liveBirth == null || !sameBirthtime(String(savedRoot.birthtime), String(liveBirth))) return false;
  }
  if (platform !== 'darwin') {
    if (savedRoot.dev == null || String(liveStat.dev) !== String(savedRoot.dev)) return false;
  }
  return true;
}

function sameDevInoIdentity(saved, liveStat, platform = process.platform) {
  if (typeof saved !== 'string' || !saved || !liveStat) return false;
  if (typeof liveStat.isSymbolicLink === 'function' && liveStat.isSymbolicLink()) return false;
  if (typeof liveStat.isDirectory !== 'function' || !liveStat.isDirectory()) return false;
  const parts = saved.split(':');
  if (parts.length === 3) {
    return sameFilesystemIdentity(saved, filesystemIdentity(liveStat), platform);
  }
  if (parts.length !== 2) return false;
  const [dev, ino] = parts;
  if (!/^\d+$/.test(dev) || !/^\d+$/.test(ino) || ino === '0') return false;
  if (String(liveStat.ino) !== ino) return false;
  if (platform === 'darwin') return true;
  return String(liveStat.dev) === dev;
}

module.exports = {
  filesystemIdentity,
  parseFilesystemIdentity,
  sameFilesystemIdentity,
  sameDirectoryStat,
  sameDevInoIdentity
};
