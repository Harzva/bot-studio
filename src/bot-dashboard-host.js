'use strict';

// Dashboard reads never open an organization store: that constructor acquires
// a lock, initializes state and recovers unfinished work. This path only checks
// an already-existing private document and returns its organization metadata.
const fs = require('node:fs');
const path = require('node:path');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');
const { primaryIdentity } = require('./primary-identity');

function exists(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function owner(stat) { return typeof process.getuid !== 'function' || stat.uid === process.getuid(); }
function directory(file, privateMode = true) {
  const stat = exists(file);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || !owner(stat) ||
      (stat.mode & (privateMode ? 0o077 : 0o022)))) throw new Error('unsafe directory');
  return stat;
}
function regular(file) {
  const stat = exists(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !owner(stat) || (stat.mode & 0o077))) {
    throw new Error('unsafe file');
  }
  return stat;
}
function unchanged(a, b) {
  return !!a === !!b && (!a || ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs', 'mode', 'nlink', 'uid'].every(key => a[key] === b[key]));
}
function readPrivateJson(file, maximum = MAX_PROFILE_BYTES) {
  const before = regular(file);
  if (!before || before.size > maximum) throw new Error('missing or oversized file');
  let value;
  if (maximum === MAX_PROFILE_BYTES) value = readProfileFile(file);
  else {
    // The small counter document has a smaller allocation/read limit than a
    // full organization snapshot, including when a writer grows it mid-read.
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      if (!unchanged(before, fs.fstatSync(fd))) throw new Error('document changed before reading');
      const buffer = Buffer.alloc(maximum + 1); let size = 0, count;
      while (size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size, null))) size += count;
      if (size > maximum || !unchanged(before, fs.fstatSync(fd))) throw new Error('document changed while reading');
      value = JSON.parse(buffer.subarray(0, size).toString('utf8'));
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  if (!unchanged(before, regular(file))) throw new Error('document changed while reading');
  return value;
}

function readExistingDashboardOrganization(dir, state) {
  const unavailable = () => ({ status: 'unavailable', organization: null,
    message: '组织资料暂不可安全读取，空间统计未知；请检查现有资料后重试。' });
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return unavailable();
    const home = directory(dir, false);
    if (!home) return { status: 'uninitialized', organization: null, message: '尚未创建工作空间。' };
    const nested = path.join(dir, 'org-workspaces'), root = directory(nested);
    // A legacy organization is not silently merged with a different nested
    // installation, even when it happens to use the same Bot IDs.
    if (exists(path.join(dir, 'organization-memory.json')) || exists(path.join(dir, 'organization-memory.json.bak'))) return unavailable();
    if (!root) {
      if (!unchanged(home, directory(dir, false))) return unavailable();
      return { status: 'uninitialized', organization: null, message: '尚未创建工作空间。' };
    }
    const file = path.join(nested, 'organization-memory.json'), main = regular(file), backup = regular(file + '.bak');
    if (!main) {
      const listing = fs.opendirSync(nested); let occupied;
      try { occupied = !!listing.readSync(); } finally { listing.closeSync(); }
      if (backup || occupied || !unchanged(root, directory(nested)) || !unchanged(home, directory(dir, false))) return unavailable();
      return { status: 'uninitialized', organization: null, message: '尚未创建工作空间。' };
    }
    const { normalizeSnapshot } = require('./org-memory-store');
    const saved = normalizeSnapshot(readPrivateJson(file));
    if (!unchanged(main, regular(file)) || !unchanged(backup, regular(file + '.bak')) ||
        !unchanged(root, directory(nested)) || !unchanged(home, directory(dir, false))) return unavailable();
    const identity = primaryIdentity(state), alive = new Set((state && Array.isArray(state.bots) ? state.bots : []).map(bot => bot && bot.id));
    if (identity.primaryStatus !== 'ready' || identity.primaryBotId !== saved.organization.primaryBotId ||
        saved.organization.spaces.some(space => space.memberBotIds.some(botId => !alive.has(botId)))) return unavailable();
    return { status: 'ready', organization: structuredClone(saved.organization), message: '' };
  } catch (_) { return unavailable(); }
}

module.exports = { readExistingDashboardOrganization, readPrivateJson, directory, regular, unchanged };
