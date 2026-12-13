'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: spawnChild } = require('node:child_process');

const failure = code => Object.assign(new Error(code), { code });
const SAFE_SCALAR = value => typeof value === 'string' && value.length > 0 && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value);
const SAFE_PATH = value => SAFE_SCALAR(value) && path.isAbsolute(value);
const SOCKET_PATH_MAX = 1000;

function parseJsonOutput(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  try {
    const whole = JSON.parse(text);
    if (whole && typeof whole === 'object' && !Array.isArray(whole)) return whole;
  } catch (_) {}
  for (const line of text.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return null;
}

function daemonSummary(value) {
  if (!value || typeof value !== 'object') return null;
  const socketPath = value.socketPath ?? value.socket ?? value.sock;
  if (!SAFE_PATH(socketPath) || socketPath.length > SOCKET_PATH_MAX) return null;
  if (value.running === false || value.started === false) return null;
  const version = typeof value.version === 'string' || typeof value.version === 'number' ? value.version : null;
  const pid = Number.isSafeInteger(value.pid) && value.pid > 0 ? value.pid : null;
  const managedCodexPath = SAFE_PATH(value.managedCodexPath) ? value.managedCodexPath : null;
  return { socketPath, version, pid, managedCodexPath };
}

// Long-lived app-server ownership is a capability, never a version guess.
// Probe really attempts the configured Home's daemon and a real socket is
// required before any proxy connection is permitted. Failure is a safe direct
// fallback; only invalid arguments are thrown.
class CodexAppServerHostManager {
  constructor({ spawn = spawnChild, env = process.env, now = Date.now, platform = process.platform,
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
    daemonStartTimeoutMs = 8000, daemonProbeTimeoutMs = 3000 } = {}) {
    if (typeof spawn !== 'function' || typeof now !== 'function' || typeof platform !== 'string') throw failure('CODEX_HOST_CONTEXT_INVALID');
    Object.assign(this, { spawn, env, now, platform, uid,
      daemonStartTimeoutMs: Math.max(100, Number(daemonStartTimeoutMs) || 8000),
      daemonProbeTimeoutMs: Math.max(100, Number(daemonProbeTimeoutMs) || 3000) });
    this.cache = new Map();
    this.daemons = new Map();
    this.closed = false;
  }

  _context(context) {
    if (!context || typeof context !== 'object' || !SAFE_SCALAR(context.bin) ||
        !context.home || typeof context.home !== 'object' || !SAFE_PATH(context.home.path) ||
        context.home.identity !== undefined && !/^\d+:\d+$/.test(context.home.identity) ||
        !SAFE_PATH(context.cwd)) throw failure('CODEX_HOST_CONTEXT_INVALID');
    return context;
  }

  _key(context) {
    return `${context.home.id || ''}|${context.home.identity || ''}|${context.bin}`;
  }

  _supportsSharedIdentity(context) {
    // Per-turn MCP, computer-tool sessions and runtime bearer authorizations
    // are execution identities, not daemon configuration. Never blend them.
    if (context.runtimeAuthorization) return false;
    if (Array.isArray(context.mcpServers) && context.mcpServers.length > 0) return false;
    if (context.credentialStore !== undefined && context.credentialStore !== 'file') return false;
    if (typeof context.home.path !== 'string' || typeof context.home.identity !== 'string') return false;
    return true;
  }

  _run(context, args, timeoutMs) {
    return new Promise(resolve => {
      let settled = false;
      let stdout = '';
      let child;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let timer;
      try {
        child = this.spawn(context.bin, args, {
          cwd: context.cwd,
          env: context.env || this.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: false
        });
      } catch (_) {
        resolve({ code: null, error: 'CODEX_SPAWN_FAILED', stdout: '', timedOut: false });
        return;
      }
      timer = setTimeout(() => {
        try { child.kill?.('SIGKILL'); } catch (_) {}
        finish({ code: null, error: 'CODEX_DAEMON_TIMEOUT', stdout, timedOut: true });
      }, timeoutMs);
      try { child.stdout?.setEncoding?.('utf8'); } catch (_) {}
      child.stdout?.on?.('data', chunk => { if (stdout.length < 1024 * 1024) stdout += String(chunk); });
      // Never retain stderr: it may echo credential-bearing environment data.
      child.stderr?.on?.('data', () => {});
      child.once?.('error', () => finish({ code: null, error: 'CODEX_SPAWN_FAILED', stdout, timedOut: false }));
      child.once?.('close', code => finish({ code, error: null, stdout, timedOut: false }));
    });
  }

  _validateSocket(socketPath, context) {
    if (!SAFE_PATH(socketPath) || socketPath.length > SOCKET_PATH_MAX) throw failure('CODEX_SOCKET_PATH');
    let stat;
    try { stat = fs.lstatSync(socketPath); } catch (_) { throw failure('CODEX_SOCKET_MISSING'); }
    if (!stat.isSocket() || stat.isSymbolicLink()) throw failure('CODEX_SOCKET_TYPE');
    if (this.uid != null && stat.uid !== this.uid) throw failure('CODEX_SOCKET_OWNER');
    if ((stat.mode & 0o022) !== 0) throw failure('CODEX_SOCKET_MODE');
    const parent = path.dirname(socketPath);
    let parentStat;
    try { parentStat = fs.lstatSync(parent); } catch (_) { throw failure('CODEX_SOCKET_PARENT'); }
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw failure('CODEX_SOCKET_PARENT');
    if (this.uid != null && parentStat.uid !== this.uid) throw failure('CODEX_SOCKET_PARENT_OWNER');
    if ((parentStat.mode & 0o022) !== 0) throw failure('CODEX_SOCKET_PARENT_MODE');
    let parentReal;
    let homeReal;
    try {
      parentReal = fs.realpathSync(parent);
      homeReal = fs.realpathSync(context.home.path);
    } catch (_) { throw failure('CODEX_SOCKET_LOCATION'); }
    if (parentReal !== homeReal && !parentReal.startsWith(homeReal + path.sep)) throw failure('CODEX_SOCKET_LOCATION');
    return { dev: stat.dev, ino: stat.ino };
  }

  _recordDaemon(context, summary, owned) {
    const homeId = context.home.id || context.home.path;
    const record = {
      homeId,
      bin: context.bin,
      env: context.env || this.env,
      cwd: context.cwd,
      homePath: context.home.path,
      socketPath: summary.socketPath,
      owned,
      version: summary.version,
      pid: summary.pid,
      managedCodexPath: summary.managedCodexPath,
      socketIdentity: summary.socketIdentity,
      startedAt: this.now()
    };
    this.daemons.set(homeId, record);
    return record;
  }

  _daemonResult(context, record, reason, probeError = null) {
    return {
      backend: 'daemon',
      reason,
      daemon: { socketPath: record.socketPath, owned: record.owned, version: record.version,
        pid: record.pid, managedCodexPath: record.managedCodexPath,
        startedNow: record.startedNow === true },
      probeError
    };
  }

  async _readVersion(context) {
    const result = await this._run(context, ['app-server', 'daemon', 'version'], this.daemonProbeTimeoutMs);
    if (result.timedOut) return { daemon: null, error: 'CODEX_DAEMON_TIMEOUT' };
    if (result.error) return { daemon: null, error: result.error };
    if (result.code !== 0) return { daemon: null, error: 'CODEX_DAEMON_UNAVAILABLE' };
    const summary = daemonSummary(parseJsonOutput(result.stdout));
    return summary ? { daemon: summary, error: null } : { daemon: null, error: 'CODEX_DAEMON_INVALID_RESPONSE' };
  }

  async _start(context) {
    const result = await this._run(context, ['app-server', 'daemon', 'start'], this.daemonStartTimeoutMs);
    if (result.timedOut) return { daemon: null, error: 'CODEX_DAEMON_TIMEOUT' };
    if (result.error) return { daemon: null, error: result.error };
    if (result.code !== 0) return { daemon: null, error: 'CODEX_DAEMON_START_FAILED' };
    const parsed = daemonSummary(parseJsonOutput(result.stdout));
    if (parsed) return { daemon: parsed, error: null };
    const version = await this._readVersion(context);
    return version.daemon ? version : { daemon: null, error: 'CODEX_DAEMON_INVALID_RESPONSE' };
  }

  async _probe(context) {
    if (this.closed) return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: 'CODEX_HOST_CLOSED' } };
    if (!['darwin', 'linux'].includes(this.platform)) {
      return { backend: 'direct', reason: 'platform-unsupported', daemon: null, probeError: { code: 'CODEX_PLATFORM_UNSUPPORTED' } };
    }
    if (!this._supportsSharedIdentity(context)) {
      return { backend: 'direct', reason: 'unsupported-identity', daemon: null, probeError: null };
    }
    const existing = await this._readVersion(context);
    if (existing.daemon) {
      try {
        const socketIdentity = this._validateSocket(existing.daemon.socketPath, context);
        const known = this.daemons.get(context.home.id || context.home.path);
        if (existing.daemon.managedCodexPath) {
          let currentBinary = null, managedBinary = null;
          try { currentBinary = fs.realpathSync(context.bin); } catch (_) {}
          try { managedBinary = fs.realpathSync(existing.daemon.managedCodexPath); } catch (_) {}
          if (!currentBinary || !managedBinary || currentBinary !== managedBinary) {
            return { backend: 'direct', reason: 'daemon-binary-mismatch', daemon: null,
              probeError: { code: 'CODEX_DAEMON_BINARY_CHANGED' } };
          }
        }
        // Ownership is a creation-time fact. A daemon that replaced the same
        // socket path is external even when the path string and pid are equal;
        // never let a later probe promote it to owned and stop it on exit.
        const owned = known?.owned === true && known.socketPath === existing.daemon.socketPath &&
          known.socketIdentity?.dev === socketIdentity.dev && known.socketIdentity?.ino === socketIdentity.ino;
        const record = this._recordDaemon(context, { ...existing.daemon, socketIdentity }, owned);
        return this._daemonResult(context, record, owned ? 'daemon-ready' : 'daemon-external');
      } catch (error) {
        return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: error.code } };
      }
    }
    // A hung daemon probe is not evidence that starting a second daemon is
    // safe. Report the real failure instead of compounding it.
    if (existing.error === 'CODEX_DAEMON_TIMEOUT') {
      return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: existing.error } };
    }
    const started = await this._start(context);
    if (!started.daemon) {
      return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: started.error } };
    }
    try {
      const socketIdentity = this._validateSocket(started.daemon.socketPath, context);
      const record = this._recordDaemon(context, { ...started.daemon, socketIdentity }, true);
      record.startedNow = true;
      return this._daemonResult(context, record, 'daemon-ready');
    } catch (error) {
      // Never connect to a daemon we just started but cannot verify. Stop only
      // the owned instance; external daemons are left untouched.
      const homeId = context.home.id || context.home.path;
      const record = this._recordDaemon(context, { ...started.daemon, socketIdentity: null }, true);
      await this._stopRecord(homeId, record);
      return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: error.code } };
    }
  }

  async probe(context) {
    this._context(context);
    const key = this._key(context);
    if (this.cache.has(key)) return this.cache.get(key);
    const result = await this._probe(context);
    this.cache.set(key, result);
    return result;
  }

  async ensureDaemon(context) {
    this._context(context);
    if (this.closed) return null;
    const probe = await this.probe(context);
    if (probe.backend !== 'daemon' || !probe.daemon) return null;
    const homeId = context.home.id || context.home.path;
    const record = this.daemons.get(homeId);
    if (!record || record.socketPath !== probe.daemon.socketPath) return null;
    try {
      const identity = this._validateSocket(record.socketPath, context);
      // A socket replaced between probe and connect is not the verified one.
      if (record.socketIdentity && (identity.dev !== record.socketIdentity.dev || identity.ino !== record.socketIdentity.ino)) {
        this.cache.delete(this._key(context));
        return null;
      }
      record.socketIdentity = identity;
    } catch (_) {
      this.cache.delete(this._key(context));
      return null;
    }
    const startedNow = record.startedNow === true;
    record.startedNow = false;
    return { socketPath: record.socketPath, owned: record.owned, version: record.version,
      pid: record.pid, managedCodexPath: record.managedCodexPath, startedNow };
  }

  async _stopRecord(homeId, record) {
    // Stopping is only safe while the verified socket is still the one this
    // process started. A replaced socket may belong to an external daemon.
    if (record.socketPath) {
      let socketStat;
      try {
        socketStat = fs.lstatSync(record.socketPath);
      } catch (error) {
        if (error.code === 'ENOENT') {
          this.daemons.delete(homeId);
          return { stopped: false, external: false, evidence: { homeId,
            socketPath: record.socketPath, pid: record.pid || null, status: 'already-gone' } };
        }
        return { stopped: false, external: 'uncertain', evidence: { homeId,
          socketPath: record.socketPath, pid: record.pid || null, code: 'CODEX_DAEMON_IDENTITY_CHANGED' } };
      }
      if (socketStat) {
        let identity;
        try {
          identity = this._validateSocket(record.socketPath, { home: { path: record.homePath } });
        } catch (_) {
          return { stopped: false, external: 'uncertain', evidence: { homeId,
            socketPath: record.socketPath, pid: record.pid || null, code: 'CODEX_DAEMON_IDENTITY_CHANGED' } };
        }
        if (record.socketIdentity &&
            (identity.dev !== record.socketIdentity.dev || identity.ino !== record.socketIdentity.ino)) {
          return { stopped: false, external: 'uncertain', evidence: { homeId,
            socketPath: record.socketPath, pid: record.pid || null, code: 'CODEX_DAEMON_IDENTITY_CHANGED' } };
        }
        if (record.pid) {
          const current = await this._readVersion({ bin: record.bin, env: record.env, cwd: record.cwd });
          if (current.daemon?.pid && current.daemon.pid !== record.pid) {
            return { stopped: false, external: 'uncertain', evidence: { homeId,
              socketPath: record.socketPath, pid: record.pid, code: 'CODEX_DAEMON_IDENTITY_CHANGED' } };
          }
        }
      }
    }
    const result = await this._run({ bin: record.bin, env: record.env, cwd: record.cwd },
      ['app-server', 'daemon', 'stop'], Math.min(this.daemonStartTimeoutMs, 3000));
    const stopped = !result.timedOut && !result.error && result.code === 0;
    const evidence = { homeId, socketPath: record.socketPath || null, pid: record.pid || null,
      command: 'app-server daemon stop', status: stopped ? 'stopped' : 'not-confirmed',
      ...(result.error ? { code: result.error } : {}) };
    this.daemons.delete(homeId);
    return { stopped, external: false, evidence };
  }

  async stopOwned(homeId) {
    if (typeof homeId !== 'string' || !homeId) throw failure('CODEX_HOST_CONTEXT_INVALID');
    const record = this.daemons.get(homeId);
    if (!record) {
      this._invalidateCache(homeId);
      return { stopped: false, external: false, evidence: { homeId, status: 'not-found' } };
    }
    if (!record.owned) {
      return { stopped: false, external: true, evidence: { homeId, socketPath: record.socketPath,
        pid: record.pid, status: 'external-preserved' } };
    }
    const result = await this._stopRecord(homeId, record);
    // Uncertain identity must keep the probe cache so a later probe does not
    // silently treat the replacement as our daemon.
    if (result.external !== 'uncertain') this._invalidateCache(homeId);
    return result;
  }

  _invalidateCache(homeId) {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${homeId}|`) || key.includes(`|${homeId}|`) || key === homeId) this.cache.delete(key);
    }
  }

  async stopAllOwned() {
    const results = [];
    for (const [homeId, record] of [...this.daemons]) {
      if (!record.owned) continue;
      results.push(await this._stopRecord(homeId, record));
    }
    return results;
  }

  invalidateHome(homeId) {
    if (homeId === undefined || homeId === null) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${homeId}|`) || key.includes(`|${homeId}|`)) this.cache.delete(key);
    }
  }

  snapshot() {
    return { daemons: [...this.daemons.values()].map(record => ({
      homeId: record.homeId,
      socketPath: record.socketPath,
      owned: record.owned,
      version: record.version,
      pid: record.pid,
      managedCodexPath: record.managedCodexPath,
      startedAt: record.startedAt
    })) };
  }

  close() {
    this.closed = true;
    this.cache.clear();
  }
}

module.exports = { CodexAppServerHostManager };
