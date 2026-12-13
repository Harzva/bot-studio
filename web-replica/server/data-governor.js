'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const contract = require('../shared/contract');
const { runtimeRoot: defaultRuntimeRoot } = require('../shared/runtime-root');
const { acquireNodeInstanceLock } = require('../../src/node-instance-lock');

const MAX_BACKUPS = 20;
const REAL_USER_HOME = os.userInfo().homedir || os.homedir();
const REAL_DESKTOP_OPENBOT_DIR = path.resolve(
  path.join(REAL_USER_HOME, 'Library', 'Application Support', 'openbot')
);

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveRealOrLexical(targetPath) {
  const abs = path.resolve(targetPath);
  const parts = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length ? path.join(real, ...parts.reverse()) : real;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(cur);
        if (parent === cur) return abs;
        parts.push(path.basename(cur));
        cur = parent;
        continue;
      }
      return abs;
    }
  }
}

function isPidAliveWithCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, command: '' };
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return { alive: false, command: '' };
  }
  try {
    const cmd = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!cmd) return { alive: false, command: '' };
    return { alive: true, command: cmd };
  } catch (_) {
    try {
      process.kill(pid, 0);
      return { alive: true, command: '' };
    } catch (gone) {
      if (gone && gone.code === 'ESRCH') return { alive: false, command: '' };
      return { alive: true, command: '' };
    }
  }
}

function inspectSingletonLock(dir) {
  const lockPath = path.join(dir, 'SingletonLock');
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, alive: false, pid: null, target: null, command: '' };
    }
    return { exists: true, alive: true, pid: null, target: null, command: '', error: err.message };
  }

  if (!stat.isSymbolicLink()) {
    return { exists: true, alive: true, pid: null, target: null, command: '', nonSymlink: true };
  }

  let target = '';
  try {
    target = fs.readlinkSync(lockPath);
  } catch (err) {
    return { exists: true, alive: true, pid: null, target: null, command: '', error: err.message };
  }

  const m = /-(\d+)$/.exec(target);
  const pid = m ? Number.parseInt(m[1], 10) : null;
  if (!Number.isInteger(pid) || pid <= 0) {
    return { exists: true, alive: false, pid: null, target, command: '' };
  }
  const proc = isPidAliveWithCommand(pid);
  return {
    exists: true,
    alive: proc.alive,
    pid,
    target,
    command: proc.command,
  };
}

function inspectNodeLockFile(lockPath) {
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { exists: true, alive: true, path: lockPath, pid: null, invalid: true };
    }
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pid = Number.isInteger(data?.pid) ? data.pid : null;
    if (!pid) return { exists: true, alive: false, path: lockPath, pid: null };
    const proc = isPidAliveWithCommand(pid);
    return {
      exists: true,
      alive: proc.alive,
      path: lockPath,
      pid,
      hostname: data.hostname || null,
      started: data.started || null,
      home: data.home || null,
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, alive: false, path: lockPath, pid: null };
    return { exists: true, alive: true, path: lockPath, pid: null, error: err.message };
  }
}

async function probeCliBridge(dir) {
  const endpointFile = path.join(dir, 'cli-bridge', 'endpoint.json');
  const tokenFile = path.join(dir, 'cli-bridge', 'token');
  if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) {
    return { present: false, reachable: false, port: null, pid: null };
  }
  let endpoint;
  let token;
  try {
    endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  } catch (err) {
    return { present: true, reachable: false, port: null, pid: null, error: err.message };
  }
  if (!endpoint || endpoint.version !== 1 || !Number.isInteger(endpoint.port) || !token) {
    return { present: true, reachable: false, port: endpoint?.port || null, pid: endpoint?.pid || null };
  }
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}/v1/status`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) {
      return { present: true, reachable: false, port: endpoint.port, pid: endpoint.pid || null, httpStatus: res.status };
    }
    const payload = await res.json().catch(() => null);
    return {
      present: true,
      reachable: Boolean(payload && payload.ok !== false),
      port: endpoint.port,
      pid: endpoint.pid || null,
    };
  } catch (err) {
    return {
      present: true,
      reachable: false,
      port: endpoint.port,
      pid: endpoint.pid || null,
      error: err?.code || err?.message || 'unreachable',
    };
  }
}

class DataGovernor {
  constructor(options = {}) {
    if (!options.dataDir) throw new Error('DataGovernor requires dataDir');
    this.dataDir = path.resolve(options.dataDir);
    this.resolvedDataDir = resolveRealOrLexical(this.dataDir);
    this.desktopDataDir = path.resolve(
      options.desktopDataDir || process.env.BOTSTUDIO_WEB_DESKTOP_DATA_DIR || REAL_DESKTOP_OPENBOT_DIR
    );
    this.resolvedDesktopDataDir = resolveRealOrLexical(this.desktopDataDir);
    this.runtimeRoot = path.resolve(
      options.runtimeRoot || defaultRuntimeRoot()
    );
    this.sseHub = options.sseHub || null;
    this.readonlyFlag = Boolean(options.readonly);

    if (typeof options.isolated === 'boolean') {
      this.isolated = options.isolated;
    } else {
      this.isolated = this.resolvedDataDir !== this.resolvedDesktopDataDir;
    }

    this.profileHash = crypto.createHash('sha256').update(this.resolvedDataDir).digest('hex').slice(0, 16);
    this.backupDir = path.join(this.runtimeRoot, 'backups', this.profileHash);

    this.mode = contract.GOVERNOR_MODES.FENCED_READONLY;
    this.fenceReason = null;
    this.initialized = false;
    this.nodeLock = null;
    this.watcher = null;
    this.singletonLock = { exists: false, alive: false, pid: null };
    this.nodeInstanceLockInfo = { exists: false, alive: false, pid: null };
    this.agentPluginsLockInfo = { exists: false, alive: false, pid: null };
    this.bridgeInfo = { present: false, reachable: false, port: null, pid: null };

    this._fileMutexes = new Map();
    this._activeWrites = new Set();
    this._lastKnownHashes = new Map();
    this._backupSeq = 0;
  }

  async init() {
    if (this.isolated && !this.readonlyFlag) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      this.resolvedDataDir = resolveRealOrLexical(this.dataDir);
    }

    this.singletonLock = inspectSingletonLock(this.dataDir);
    this.nodeInstanceLockInfo = inspectNodeLockFile(path.join(this.dataDir, '.node-instance.lock'));
    this.agentPluginsLockInfo = inspectNodeLockFile(
      path.join(this.dataDir, 'agent-plugins', '.node-instance.lock')
    );

    if (this.readonlyFlag) {
      this.mode = contract.GOVERNOR_MODES.FENCED_READONLY;
      this.fenceReason = 'Started with --readonly flag';
      this.initialized = true;
      return this.status();
    }

    if (this.isolated) {
      this.mode = contract.GOVERNOR_MODES.ISOLATED_PROFILE;
      this.fenceReason = null;
      this._recordInitialFileHash(path.join(this.dataDir, 'bots.json'));
      this.initialized = true;
      return this.status();
    }

    // Non-isolated target (desktop openbot or cloned desktop-mode dir)
    if (this.singletonLock.alive) {
      this.bridgeInfo = await probeCliBridge(this.dataDir);
      if (this.bridgeInfo.reachable) {
        this.mode = contract.GOVERNOR_MODES.LIVE_BRIDGE_PROXY;
        this.fenceReason = null;
      } else {
        this.mode = contract.GOVERNOR_MODES.FENCED_READONLY;
        this.fenceReason = 'Desktop SingletonLock is held by a live process without a reachable CliBridge';
      }
      this.initialized = true;
      return this.status();
    }

    // Desktop is not running -> try to acquire exclusive Node instance lock
    try {
      this.nodeLock = await acquireNodeInstanceLock(this.dataDir);
      this.nodeInstanceLockInfo = inspectNodeLockFile(path.join(this.dataDir, '.node-instance.lock'));
      this.mode = contract.GOVERNOR_MODES.DIRECT_DATA_EXCLUSIVE;
      this.fenceReason = null;
      this._recordInitialFileHash(path.join(this.dataDir, 'bots.json'));
      this._startWatching();
    } catch (err) {
      this.mode = contract.GOVERNOR_MODES.FENCED_READONLY;
      this.fenceReason = err?.message || 'Unable to acquire exclusive Node instance lock';
    }

    this.initialized = true;
    return this.status();
  }

  _recordInitialFileHash(filePath) {
    const resolved = path.resolve(filePath);
    const info = this.readFileWithHash(resolved);
    if (info.exists && info.sha256) {
      this._lastKnownHashes.set(resolved, info.sha256);
    }
  }

  _startWatching() {
    if (this.watcher || this.mode !== contract.GOVERNOR_MODES.DIRECT_DATA_EXCLUSIVE) return;
    try {
      this.watcher = fs.watch(this.dataDir, { persistent: false }, (_eventType, filename) => {
        if (this.mode !== contract.GOVERNOR_MODES.DIRECT_DATA_EXCLUSIVE) return;
        const name = filename ? String(filename) : '';
        if (!name || name === 'SingletonLock') {
          const lock = inspectSingletonLock(this.dataDir);
          if (lock.alive) {
            this.singletonLock = lock;
            this.fenceReadonly('Desktop SingletonLock created mid-session');
            return;
          }
        }
        if (!name || name === 'bots.json') {
          const botsPath = path.resolve(path.join(this.dataDir, 'bots.json'));
          if (this._activeWrites.has(botsPath)) return;
          const prevHash = this._lastKnownHashes.get(botsPath);
          if (prevHash) {
            const current = this.readFileWithHash(botsPath);
            if (!current.exists || current.sha256 !== prevHash) {
              this.fenceReadonly('External modification of bots.json detected mid-session');
            }
          }
        }
      });
      if (typeof this.watcher.unref === 'function') {
        this.watcher.unref();
      }
      this.watcher.on('error', () => {});
    } catch (_) {}
  }

  _stopWatching() {
    if (this.watcher) {
      try { this.watcher.close(); } catch (_) {}
      this.watcher = null;
    }
  }

  fenceReadonly(reason = 'Fenced to readonly') {
    const changed = this.mode !== contract.GOVERNOR_MODES.FENCED_READONLY;
    this.mode = contract.GOVERNOR_MODES.FENCED_READONLY;
    this.fenceReason = reason;
    this._stopWatching();
    if (this.nodeLock) {
      const lock = this.nodeLock;
      this.nodeLock = null;
      Promise.resolve(lock.release()).catch(() => {});
    }
    if (changed && this.sseHub) {
      this.sseHub.publish({
        topic: contract.SSE_TOPICS.GOVERNOR_CHANGED,
        payload: this.status(),
      });
    }
  }

  assertSafeWritePath(targetPath) {
    const resolvedTarget = resolveRealOrLexical(targetPath);
    const realProdDir = resolveRealOrLexical(REAL_DESKTOP_OPENBOT_DIR);
    if (this.isolated || this.resolvedDataDir !== realProdDir) {
      if (resolvedTarget === realProdDir || resolvedTarget.startsWith(realProdDir + path.sep)) {
        throw Object.assign(
          new Error(`Refusing write inside production desktop directory: ${resolvedTarget}`),
          { status: 423, code: 'PROD_WRITE_FENCED' }
        );
      }
    }
    return resolvedTarget;
  }

  assertWritable({ allowBridgeProxy = false } = {}) {
    if (this.mode === contract.GOVERNOR_MODES.FENCED_READONLY) {
      throw Object.assign(
        new Error(this.fenceReason || 'DataGovernor is in FENCED_READONLY mode'),
        { status: 423, code: 'FENCED_READONLY' }
      );
    }
    if (!allowBridgeProxy && this.mode === contract.GOVERNOR_MODES.LIVE_BRIDGE_PROXY) {
      throw Object.assign(
        new Error('Direct disk mutation is fenced in LIVE_BRIDGE_PROXY mode'),
        { status: 409, code: 'BRIDGE_PROXY_UNSUPPORTED' }
      );
    }
    return true;
  }

  readFileWithHash(filePath) {
    const resolved = path.resolve(filePath);
    try {
      const raw = fs.readFileSync(resolved);
      const sha256 = sha256Buffer(raw);
      let data = null;
      try { data = JSON.parse(raw.toString('utf8')); } catch (_) {}
      return { exists: true, raw, data, sha256 };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, raw: null, data: null, sha256: null };
      }
      throw err;
    }
  }

  _withFileLock(resolvedPath, fn) {
    const prev = this._fileMutexes.get(resolvedPath) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    const tail = prev.then(() => next);
    this._fileMutexes.set(resolvedPath, tail);
    return prev.then(fn).finally(() => {
      release();
      if (this._fileMutexes.get(resolvedPath) === tail) {
        this._fileMutexes.delete(resolvedPath);
      }
    });
  }

  _createBackup(resolvedPath) {
    if (!fs.existsSync(resolvedPath)) return null;
    fs.mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
    const base = path.basename(resolvedPath);
    this._backupSeq += 1;
    const stamp = `${Date.now()}-${String(this._backupSeq).padStart(4, '0')}`;
    const backupFile = path.join(this.backupDir, `${base}.${stamp}.bak`);
    const content = fs.readFileSync(resolvedPath);
    const fd = fs.openSync(backupFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    // Prune to keep ring of at most MAX_BACKUPS (20) copies per basename
    const prefix = `${base}.`;
    const entries = fs.readdirSync(this.backupDir)
      .filter(name => name.startsWith(prefix) && name.endsWith('.bak'))
      .sort();
    if (entries.length > MAX_BACKUPS) {
      const toDelete = entries.slice(0, entries.length - MAX_BACKUPS);
      for (const old of toDelete) {
        try { fs.unlinkSync(path.join(this.backupDir, old)); } catch (_) {}
      }
    }
    return backupFile;
  }

  async writeJsonAtomic(filePath, nextObj, options = {}) {
    const resolvedPath = this.assertSafeWritePath(filePath);
    return this._withFileLock(resolvedPath, async () => {
      // 1. Check writable mode
      if (this.mode === contract.GOVERNOR_MODES.FENCED_READONLY) {
        throw Object.assign(
          new Error(this.fenceReason || 'DataGovernor is in FENCED_READONLY mode'),
          { status: 423, code: 'FENCED_READONLY' }
        );
      }
      if (this.mode === contract.GOVERNOR_MODES.LIVE_BRIDGE_PROXY) {
        throw Object.assign(
          new Error('Direct disk write is unsupported in LIVE_BRIDGE_PROXY mode'),
          { status: 409, code: 'BRIDGE_PROXY_UNSUPPORTED' }
        );
      }

      // 2. Path safety check
      this.assertSafeWritePath(resolvedPath);

      // 3. Re-check Desktop SingletonLock live status right before write
      if (!this.isolated) {
        const liveSingleton = inspectSingletonLock(this.dataDir);
        if (liveSingleton.alive) {
          this.singletonLock = liveSingleton;
          this.fenceReadonly('Desktop SingletonLock detected right before write');
          throw Object.assign(
            new Error('Desktop application started mid-session; writes are now fenced'),
            { status: 423, code: 'FENCED_READONLY' }
          );
        }
      }

      // 4. OCC sha256 check
      const diskInfo = this.readFileWithHash(resolvedPath);
      if (options.expectedSha256 !== undefined) {
        if (diskInfo.sha256 !== options.expectedSha256) {
          this.fenceReadonly('OCC sha256 mismatch detected on disk before write');
          throw Object.assign(
            new Error('Concurrent modification detected on disk (OCC sha256 mismatch)'),
            { status: 423, code: 'FENCED_READONLY' }
          );
        }
      } else if (!this.isolated && this._lastKnownHashes.has(resolvedPath)) {
        const expected = this._lastKnownHashes.get(resolvedPath);
        if (diskInfo.sha256 !== expected) {
          this.fenceReadonly('External modification detected on disk before write');
          throw Object.assign(
            new Error('External modification detected on disk'),
            { status: 423, code: 'FENCED_READONLY' }
          );
        }
      }

      // 5. Anti-wipe guard
      const minBotCount = Number.isFinite(options.minBotCount) ? options.minBotCount : 0;
      if (minBotCount > 0 && Array.isArray(nextObj?.bots) && nextObj.bots.length === 0) {
        throw Object.assign(
          new Error('Anti-wipe guard refused writing 0 bots over non-empty bots state'),
          { status: 409, code: 'ANTI_WIPE_GUARD' }
        );
      }

      // 6. Create backup in <runtimeRoot>/backups/<profileHash>/
      this._activeWrites.add(resolvedPath);
      try {
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
        this._createBackup(resolvedPath);

        // 7. Atomic tmp + fsync + rename
        const serialized = JSON.stringify(nextObj, null, 2) + '\n';
        const buf = Buffer.from(serialized, 'utf8');
        const newSha256 = sha256Buffer(buf);
        const tmpPath = `${resolvedPath}.tmp.${crypto.randomBytes(8).toString('hex')}`;
        const fileMode = options.mode || 0o600;
        const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, fileMode);
        try {
          fs.fchmodSync(fd, fileMode);
          fs.writeFileSync(fd, buf);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmpPath, resolvedPath);
        this._lastKnownHashes.set(resolvedPath, newSha256);
        return { ok: true, sha256: newSha256, path: resolvedPath };
      } finally {
        this._activeWrites.delete(resolvedPath);
      }
    });
  }

  async writeBotsState(nextState, options = {}) {
    const botsFile = path.join(this.dataDir, 'bots.json');
    return this.writeJsonAtomic(botsFile, nextState, options);
  }

  status() {
    const spec = contract.GOVERNOR_MODE_SPECS[this.mode] || contract.GOVERNOR_MODE_SPECS.FENCED_READONLY;
    return {
      mode: this.mode,
      readonly: contract.isReadonlyMode(this.mode),
      writesAllowed: spec.writesAllowed,
      usesDesktopBridge: spec.usesDesktopBridge,
      isolated: this.isolated,
      profileHash: this.profileHash,
      fenceReason: this.fenceReason,
      lockHolders: {
        singletonLock: {
          exists: this.singletonLock.exists,
          alive: this.singletonLock.alive,
          pid: this.singletonLock.pid,
        },
        nodeInstanceLock: {
          exists: this.nodeInstanceLockInfo.exists,
          alive: this.nodeInstanceLockInfo.alive,
          pid: this.nodeInstanceLockInfo.pid,
          heldBySelf: Boolean(this.nodeLock),
        },
        agentPluginsLock: {
          exists: this.agentPluginsLockInfo.exists,
          alive: this.agentPluginsLockInfo.alive,
          pid: this.agentPluginsLockInfo.pid,
        },
      },
      bridge: {
        present: this.bridgeInfo.present,
        reachable: this.bridgeInfo.reachable,
        port: this.bridgeInfo.port,
        pid: this.bridgeInfo.pid,
      },
    };
  }

  async close() {
    this._stopWatching();
    if (this.nodeLock) {
      const lock = this.nodeLock;
      this.nodeLock = null;
      await lock.release().catch(() => {});
    }
  }
}

module.exports = {
  DataGovernor,
  REAL_DESKTOP_OPENBOT_DIR,
  inspectSingletonLock,
  inspectNodeLockFile,
  probeCliBridge,
};
