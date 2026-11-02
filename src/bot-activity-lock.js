'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { acquireNodeInstanceLock, LOCK_NAME } = require('./node-instance-lock');
const { persistActivityFault } = require('./bot-activity-fault');
const leases = new WeakMap();
function fail(reason) { throw Object.assign(new Error(reason), { reason, code: 'BOT_ACTIVITY_WRITER_LOCKED' }); }
function paths(dir) {
  const home = path.join(dir, '.bot-activity-writer');
  return { home, file: path.join(home, LOCK_NAME), legacy: path.join(dir, 'bot-activity.json.lock') };
}
function stat(file) { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
function privateDirectory(dir) {
  const s = stat(dir);
  if (!s || !s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) || fs.realpathSync(dir) !== dir) fail('unsafe-writer-directory');
  return s;
}
function ensureActivityLockDirectory(dir) {
  privateDirectory(dir);
  const p = paths(dir);
  if (!stat(p.home)) try { fs.mkdirSync(p.home, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  privateDirectory(p.home);
  return p;
}
function lockIdentity(file) {
  const before = stat(file);
  if (!before) return null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600 || before.uid !== process.getuid() || before.size > 8192) fail('unsafe-writer-lock');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const held = fs.fstatSync(fd);
    const text = fs.readFileSync(fd, 'utf8');
    const after = stat(file);
    if (!after || before.dev !== held.dev || before.ino !== held.ino || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail('writer-lock-changed');
    return { stat: after, text };
  } finally { fs.closeSync(fd); }
}
function assertNoLegacyLock(dir) {
  // Historical UUID locks contain no verifiable host/process owner. Never infer
  // death from age or remove them, even when the modern kernel gate is free.
  if (stat(paths(dir).legacy)) fail('unknown-legacy-writer-lock');
}
function assertActivityWriterLease(lease, dir) {
  const state = leases.get(lease);
  if (!state || !state.active || state.dir !== dir) fail('invalid-writer-lease');
  privateDirectory(dir); privateDirectory(state.home); assertNoLegacyLock(dir);
  const current = lockIdentity(state.file);
  if (!current || current.stat.dev !== state.held.stat.dev || current.stat.ino !== state.held.stat.ino || current.text !== state.held.text) fail('writer-lease-changed');
}
async function acquireActivityWriterLease(dir) {
  const p = ensureActivityLockDirectory(dir);
  assertNoLegacyLock(dir);
  const previous = lockIdentity(p.file);
  if (previous) {
    // Write coverage uncertainty BEFORE the shared helper can recover a dead
    // owner. If this process also crashes during recovery, evidence survives.
    // The timestamp bounds coverage only; it NEVER authorizes lock eviction.
    const fault = await persistActivityFault(dir, 'writer-ownership-uncertain', Math.max(0, Math.floor(Math.min(Date.now(), previous.stat.mtimeMs))));
    if (fault.status !== 'persisted') fail('writer-recovery-fault-unavailable');
  }
  // The existing helper alone proves host/boot/namespace/PID/start and owns the
  // deterministic loopback kernel gate. Unknown or live owners are refused.
  const nodeLease = await acquireNodeInstanceLock(p.home);
  try {
    assertNoLegacyLock(dir); privateDirectory(dir); privateDirectory(p.home);
    const held = lockIdentity(p.file);
    if (!held) fail('writer-lock-missing');
    for (const target of [p.home, dir]) {
      const fd = fs.openSync(target, fs.constants.O_RDONLY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    const lease = {};
    const state = { dir, ...p, held, active: true }; leases.set(lease, state);
    lease.release = async () => { if (!state.active) return; await nodeLease.release(); state.active = false; };
    return lease;
  } catch (e) { await nodeLease.release(); throw e; }
}
module.exports = { activityLockPaths: paths, ensureActivityLockDirectory, assertNoLegacyLock, acquireActivityWriterLease, assertActivityWriterLease };
