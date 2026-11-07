'use strict';

// Search → Adapt: DSH 0.2.1-rc.2 exposes string-path publication, which can
// follow a directory replaced after an await. This narrow host OS seam anchors
// IO to held directory descriptors. DSH still owns tool schemas/rendering and
// its model loop; no shell, model, discovery or native build is added here.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getSystemErrorName } = require('node:util');
const C = fs.constants, preparations = new WeakMap(), locks = new Map();
const error = (code, message) => Object.assign(new Error(message), { code });
const version = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
let native;
function posix() {
  if (!['darwin', 'linux'].includes(process.platform)) throw error('SCOPED_FS_UNSUPPORTED', 'Anchored file IO is unavailable on this platform');
  if (native) return native;
  const koffi = require('koffi');
  if (koffi.version !== '3.1.1') throw error('SCOPED_FS_UNSUPPORTED', 'Anchored file IO requires the verified Koffi runtime');
  const libc = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
  native = {
    // openat is variadic: spelling its mode as a fixed fourth parameter is
    // incorrect on Apple arm64 even though existing-file opens appear to work.
    openat: libc.func('int openat(int dirfd, const char *name, int flags, ...)'),
    fcntl: libc.func('int fcntl(int fd, int command, ...)'),
    mkdirat: libc.func('int mkdirat(int dirfd, const char *name, unsigned int mode)'),
    renameat: libc.func('int renameat(int oldfd, const char *oldname, int newfd, const char *newname)'),
    linkat: libc.func('int linkat(int oldfd, const char *oldname, int newfd, const char *newname, int flags)'),
    unlinkat: libc.func('int unlinkat(int dirfd, const char *name, int flags)'), koffi
  };
  return native;
}
function syscall(name, ...args) {
  const api = posix(), result = api[name](...args);
  if (result >= 0) return result;
  const errno = api.koffi.errno();
  throw Object.assign(error(getSystemErrorName(-errno), `Anchored ${name} failed`), { errno, syscall: name });
}
function check({ signal, guard }) {
  signal?.throwIfAborted();
  const value = guard?.();
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw error('SCOPED_GUARD_INVALID', 'File IO guard must be synchronous');
  }
  if (value === false) throw error('SCOPED_AUTHORITY_REVOKED', 'File IO authority was revoked');
  signal?.throwIfAborted();
}
function spelling(root, requested) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0') || fs.realpathSync(root) !== path.resolve(root)) {
    throw error('SCOPED_PATH_DENIED', 'File IO requires a physical absolute workspace');
  }
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0') || requested.split(/[\\/]/).includes('..')) {
    throw error('SCOPED_PATH_DENIED', 'Invalid scoped file path');
  }
  root = path.resolve(root);
  const absolute = path.resolve(root, requested), relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw error('SCOPED_PATH_DENIED', 'File path is outside its workspace');
  const rootStat = fs.lstatSync(root, { bigint: true });
  if (!rootStat.isDirectory()) throw error('SCOPED_PATH_DENIED', 'Workspace root must be a directory');
  return { root, absolute, parts: relative.split(path.sep), rootStat };
}
function openAt(parent, name, flags, mode = 0) {
  const fd = syscall('openat', parent, name, flags | C.O_NOFOLLOW | C.O_NONBLOCK, 'unsigned int', mode);
  try {
    // POSIX F_SETFD=2 / FD_CLOEXEC=1: never leak authorized descriptors into
    // another concurrently launched executable (Node opens already use this).
    syscall('fcntl', fd, 2, 'int', 1); return fd;
  } catch (failure) { fs.closeSync(fd); throw failure; }
}
function closeAll(fds) {
  let failure;
  for (const fd of [...fds].reverse()) try { fs.closeSync(fd); } catch (cause) { failure ||= cause; }
  if (failure) throw failure;
}
function anchor(location, options, create = false) {
  const fds = [], entries = [], missing = [];
  let fd;
  try {
    fd = fs.openSync(path.parse(location.root).root, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    fds.push(fd);
    let current = path.parse(location.root).root;
    const rootParts = location.root.slice(current.length).split(path.sep).filter(Boolean);
    const segments = [...rootParts, ...location.parts.slice(0, -1)];
    for (const [index, part] of segments.entries()) {
      check(options); current = path.join(current, part);
      let child;
      try { child = openAt(fd, part, C.O_RDONLY | C.O_DIRECTORY); }
      catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
        if (index < rootParts.length) throw error('SCOPED_PATH_CHANGED', 'Workspace root disappeared');
        if (!create) { missing.push(current); break; }
        syscall('mkdirat', fd, part, 0o700); options.onApplied?.();
        child = openAt(fd, part, C.O_RDONLY | C.O_DIRECTORY);
      }
      fd = child; fds.push(fd);
      entries.push({ path: current, stat: fs.fstatSync(fd, { bigint: true }) });
      if (current === location.root && !same(entries.at(-1).stat, location.rootStat)) throw error('SCOPED_PATH_CHANGED', 'Workspace root changed');
    }
    return { fd, fds, entries, missing, close: () => closeAll(fds) };
  } catch (failure) { closeAll(fds); throw failure; }
}
function verifyEntries(entries) {
  for (const entry of entries) {
    let current;
    try { current = fs.lstatSync(entry.path, { bigint: true }); } catch { throw error('SCOPED_PATH_CHANGED', 'An authorized directory moved or disappeared'); }
    if (!current.isDirectory() || !same(entry.stat, current)) throw error('SCOPED_PATH_CHANGED', 'An authorized directory was replaced');
  }
}
function leaf(parent, name) {
  let fd;
  try {
    fd = openAt(parent, name, C.O_RDONLY);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw error('FS_NOT_REGULAR_FILE', 'Scoped target must be a regular file');
    return { fd, stat, version: version(stat), close: () => fs.closeSync(fd) };
  } catch (failure) {
    if (fd !== undefined) fs.closeSync(fd);
    if (failure.code === 'ENOENT') return null;
    throw failure;
  }
}
function verifyPreparation(preparation, location) {
  if (preparation === undefined) return;
  const prior = preparations.get(preparation);
  if (!prior || prior.location.root !== location.root || prior.location.absolute !== location.absolute) throw error('SCOPED_PREPARATION_INVALID', 'File preparation belongs to another target');
  verifyEntries(prior.entries);
  for (const absent of prior.missing) if (fs.existsSync(absent)) throw error('SCOPED_PATH_CHANGED', 'An absent parent appeared after preparation');
}
function prepareScopedWrite(options) {
  check(options); const location = spelling(options.root, options.path), held = anchor(location, options);
  let target;
  try {
    if (!held.missing.length) target = leaf(held.fd, location.parts.at(-1));
    const result = Object.freeze({ version: target?.version ?? null, size: target ? Number(target.stat.size) : null });
    preparations.set(result, { location, entries: held.entries, missing: held.missing });
    verifyEntries(held.entries); check(options);
    return result;
  } finally { target?.close(); held.close(); }
}
function openScopedFile(options) {
  check(options); const location = spelling(options.root, options.path), held = anchor(location, options);
  let target, closed = false;
  try {
    if (held.missing.length || !(target = leaf(held.fd, location.parts.at(-1)))) throw error('ENOENT', 'Scoped file was not found');
    verifyEntries(held.entries); check(options);
    return { fd: target.fd, stat: target.stat, version: target.version,
      verify: () => { check(options); verifyEntries(held.entries); },
      close: () => { if (!closed) { closed = true; try { target.close(); } finally { held.close(); } } } };
  } catch (failure) { target?.close(); held.close(); throw failure; }
}
async function writeScopedText(options) {
  if (typeof options.content !== 'string' || Buffer.byteLength(options.content, 'utf8') > 1048576) throw error('FS_TOO_LARGE', 'Scoped text write exceeds 1 MiB');
  check(options); const location = spelling(options.root, options.path), key = location.absolute;
  const previous = locks.get(key) || Promise.resolve();
  let unlock; const pending = new Promise(resolve => { unlock = resolve; }); locks.set(key, pending);
  await previous;
  let held, target, temp, tempFd, applied = false;
  const changed = () => { applied = true; options.onApplied?.(); };
  try {
    check(options); verifyPreparation(options.preparation, location);
    held = anchor(location, { ...options, onApplied: changed }, true);
    target = leaf(held.fd, location.parts.at(-1));
    const initial = target?.version ?? null;
    const expected = options.expected || (options.expectedVersion !== undefined ? { kind: 'replaceIfVersion', version: options.expectedVersion } : undefined);
    if (expected && !['replaceIfVersion', 'createIfAbsent'].includes(expected.kind)) throw error('SCOPED_PRECONDITION_INVALID', 'Unknown scoped write precondition');
    if (expected?.kind === 'createIfAbsent' && target) throw error('FS_NOT_OBSERVED', 'Cannot replace an existing file without observing it');
    if (expected?.kind === 'replaceIfVersion' && (!target || initial !== expected.version) ||
        options.preparation && initial !== options.preparation.version) throw error('FS_STALE_VERSION', 'File changed after observation');
    let before = null;
    if (target && target.stat.size <= 1048576n) {
      const buffer = Buffer.alloc(1048577), count = fs.readSync(target.fd, buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, count);
      try { before = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* binary previous content is not a diff basis */ }
      if (count > 1048576) before = null;
    }
    temp = '.openbot-' + randomUUID() + '.tmp';
    tempFd = openAt(held.fd, temp, C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o600);
    const bytes = Buffer.from(options.content, 'utf8');
    for (let offset = 0; offset < bytes.length;) { check(options); offset += fs.writeSync(tempFd, bytes, offset, Math.min(65536, bytes.length - offset)); }
    fs.fsyncSync(tempFd);
    if (target) fs.fchmodSync(tempFd, Number(target.stat.mode & 0o777n));
    // Permit cancellation/configuration changes while the private file is
    // staged; all publication paths below remain anchored to held.fd.
    await new Promise(resolve => setImmediate(resolve));
    check(options); verifyEntries(held.entries);
    const current = leaf(held.fd, location.parts.at(-1));
    try { if ((current?.version ?? null) !== initial) throw error('FS_STALE_VERSION', 'File changed while the write was staged'); }
    finally { current?.close(); }
    if (initial === null || expected?.kind === 'createIfAbsent') {
      syscall('linkat', held.fd, temp, held.fd, location.parts.at(-1), 0); changed();
      syscall('unlinkat', held.fd, temp, 0); temp = undefined;
    } else { syscall('renameat', held.fd, temp, held.fd, location.parts.at(-1)); temp = undefined; changed(); }
    const published = fs.fstatSync(tempFd, { bigint: true });
    fs.fsyncSync(held.fd);
    check(options); verifyEntries(held.entries);
    return { operation: initial === null ? 'create' : 'update', version: version(published), before,
      after: options.content.replace(/\r\n/g, '\n'), actionApplied: true };
  } catch (failure) {
    if (!(failure instanceof Error)) failure = error('SCOPED_IO_FAILED', String(failure));
    if (applied) failure.actionApplied = true;
    throw failure;
  } finally {
    try {
      try { if (temp !== undefined && held) syscall('unlinkat', held.fd, temp, 0); }
      finally {
        try { if (tempFd !== undefined) fs.closeSync(tempFd); }
        finally { try { target?.close(); } finally { held?.close(); } }
      }
    } catch (failure) {
      throw Object.assign(error('AGENT_CLEANUP_FAILED', 'Anchored file scratch cleanup could not be confirmed'),
        { cause: failure, ...(applied ? { actionApplied: true } : {}) });
    } finally { unlock(); if (locks.get(key) === pending) locks.delete(key); }
  }
}
module.exports = { prepareScopedWrite, openScopedFile, writeScopedText };
