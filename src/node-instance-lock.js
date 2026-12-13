'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const LOCK_NAME = '.node-instance.lock';
const noFollow = fs.constants.O_NOFOLLOW;

function refused(message, cause) {
  return Object.assign(new Error('Node home lock: ' + message), { code: 'NODE_HOME_LOCKED', cause });
}

function command(file, args) {
  // A cold macOS launch can take several seconds to start sysctl or ps.
  // The command must still supply the actual boot or process identity.
  return execFileSync(file, args, { encoding: 'utf8', timeout: 8000,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function processStart(pid) {
  try { process.kill(pid, 0); }
  catch (e) { if (e.code === 'ESRCH') return null; throw e; }
  try {
    if (process.platform === 'linux') {
      // comm may contain spaces and parentheses; fields after the final ')' begin at field 3.
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (!/^\d+$/.test(fields[19] || '')) throw new Error('unreadable process start time');
      return fields[19];
    }
    if (process.platform === 'darwin') {
      const value = command('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
      if (!value) throw new Error('unreadable process start time');
      return value;
    }
    throw new Error('only macOS and Linux are supported');
  } catch (e) {
    // Disappearance between kill(0) and inspection is safe only when independently confirmed.
    try { process.kill(pid, 0); } catch (gone) { if (gone.code === 'ESRCH') return null; }
    throw e;
  }
}

function currentScope() {
  if (process.platform === 'linux') {
    return {
      boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      pidNamespace: fs.readlinkSync('/proc/self/ns/pid'),
      netNamespace: fs.readlinkSync('/proc/self/ns/net')
    };
  }
  if (process.platform === 'darwin') return { boot: command('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']) };
  throw new Error('only macOS and Linux are supported');
}

function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino; }

function validStart(value, platform) {
  if (typeof value !== 'string') return false;
  return platform === 'linux' ? /^\d{1,30}$/.test(value) :
    /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s{1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
}

function readLock(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
        (process.getuid && stat.uid !== process.getuid()) || stat.size > 8192) {
      throw new Error('lock must be an owner-only regular file (0600)');
    }
    const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!sameFile(stat, fs.lstatSync(file))) throw new Error('lock changed while being inspected');
    return { data, stat };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw refused('cannot safely read ' + file + '; inspect it manually (' + e.message + ')', e);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function removeOwned(file, expected) {
  const found = readLock(file);
  if (!found || !found.data || !sameFile(found.stat, expected.stat) || found.data.nonce !== expected.data.nonce) {
    throw refused('lock ownership changed; refusing to remove it');
  }
  fs.unlinkSync(file); // unlink never follows a replaced symlink.
}

function assertRecoverable(found, owner) {
  const old = found.data;
  if (!old || old.version !== 1 || old.kind !== 'openbot-node-home' || old.home !== owner.home ||
      !Number.isSafeInteger(old.pid) || old.pid < 1 || !validStart(old.started, old.platform) ||
      typeof old.nonce !== 'string' || !/^[a-f0-9]{48}$/.test(old.nonce) ||
      old.platform !== owner.platform || old.hostname !== owner.hostname || !old.scope ||
      JSON.stringify(old.scope) !== JSON.stringify(owner.scope)) {
    throw refused('existing metadata is damaged, belongs to another host/boot/namespace, or cannot be verified; inspect ' + LOCK_NAME + ' manually');
  }
  let started;
  try { started = processStart(old.pid); }
  catch (e) { throw refused('cannot confirm the previous owner has stopped; refusing recovery', e); }
  if (started === old.started) throw refused('home is already owned by live process ' + old.pid);
}

/**
 * CLI writer boundary, deliberately not attached to programmatic NodeRuntime.
 * A deterministic loopback listener serializes creation AND stale-file recovery.
 * Never retry on a different port: collisions conservatively reject another home.
 * The metadata also rejects shared filesystems across hosts/network/PID namespaces.
 */
async function acquireNodeInstanceLock(inputHome) {
  if (!noFollow) throw refused('this platform cannot open lock files without following symlinks');
  fs.mkdirSync(inputHome, { recursive: true, mode: 0o700 });
  const home = fs.realpathSync(inputHome);
  const file = path.join(home, LOCK_NAME);
  const port = 20000 + crypto.createHash('sha256').update(home).digest().readUInt32BE(0) % 25000;
  const gate = net.createServer(socket => socket.destroy());
  // No sockets are retained and no application data is accepted.
  const closeGate = () => new Promise(resolve => gate.close(() => resolve()));
  try {
    await new Promise((resolve, reject) => {
      const fail = e => reject(refused('home is already in use, or its fixed loopback gate 127.0.0.1:' + port +
        ' is occupied; refusing to start another writer', e));
      gate.once('error', fail);
      gate.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
        gate.removeListener('error', fail);
        resolve();
      });
    });
    const owner = { version: 1, kind: 'openbot-node-home', home, pid: process.pid,
      started: processStart(process.pid), platform: process.platform, hostname: os.hostname(),
      scope: currentScope(), nonce: crypto.randomBytes(24).toString('hex') };
    if (!validStart(owner.started, owner.platform) || !owner.scope.boot) throw refused('cannot identify this process safely');
    const previous = readLock(file);
    if (previous) {
      assertRecoverable(previous, owner);
      removeOwned(file, previous);
    }
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(owner) + '\n');
      fs.fsyncSync(fd);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    const held = readLock(file);
    if (!held || !held.data || held.data.nonce !== owner.nonce) throw refused('cannot confirm newly created lock ownership');
    let released = false;
    return {
      home,
      async release() {
        if (released) return;
        // Keep the kernel gate if ownership cannot be confirmed; process exit releases it.
        removeOwned(file, held);
        released = true;
        await closeGate();
      }
    };
  } catch (e) {
    await closeGate();
    throw e;
  }
}

module.exports = { acquireNodeInstanceLock, LOCK_NAME };
