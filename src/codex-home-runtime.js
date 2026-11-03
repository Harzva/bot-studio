'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { checkBeforeExecute } = require('./agents');
const { runCodexWorkspaceTurn, validateCodexHome } = require('./codex-workspace-executor');
const fail = code => Object.assign(new Error(code), { code });
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,240}$/.test(value);

// Durable receipts contain native identity only. A pending dispatch survives a
// restart as unknown and can only be discarded by an explicit reset.
class CodexHomeRuntime {
  constructor({ dir, resolveHome, prepareRuntime, runTurn = runCodexWorkspaceTurn, assertOpen = () => {} } = {}) {
    if (!path.isAbsolute(dir || '') || typeof resolveHome !== 'function' || typeof runTurn !== 'function' || typeof assertOpen !== 'function') throw fail('CODEX_RUNTIME_HOST_REQUIRED');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = fs.realpathSync(dir); this.file = path.join(this.dir, 'codex-home-sessions.json');
    if (prepareRuntime !== undefined && typeof prepareRuntime !== 'function') throw fail('CODEX_RUNTIME_HOST_REQUIRED');
    Object.assign(this, { resolveHome, prepareRuntime, runTurn, assertOpen });
    this.active = new Map(); this.resetting = new Set(); this.resettingBots = new Set(); this.stoppingHomes = new Map(); this.saved = {}; this.closed = false; this.fault = false;
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) throw fail('CODEX_SESSION_INDEX_INVALID');
      const index = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (index.schema !== 1 || !index.sessions || Array.isArray(index.sessions) || typeof index.sessions !== 'object') throw fail('CODEX_SESSION_INDEX_INVALID');
      for (const [key, row] of Object.entries(index.sessions)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !row || !token(row.botId) || typeof row.homeId !== 'string' || !/^[a-f0-9]{12}$/.test(row.homeId) ||
            typeof row.homeIdentity !== 'string' || !/^\d+:\d+$/.test(row.homeIdentity) || !path.isAbsolute(row.home || '') ||
            !path.isAbsolute(row.bin || '') || !path.isAbsolute(row.cwd || '') || !token(row.nativeSessionId) ||
            !/^[a-f0-9]{64}$/.test(row.nativeEnvironmentIdentity || '') || !['idle', 'unknown'].includes(row.status) ||
            Object.keys(row).some(k => !['botId', 'homeId', 'homeIdentity', 'home', 'bin', 'cwd', 'nativeSessionId', 'nativeEnvironmentIdentity', 'status'].includes(k))) throw fail('CODEX_SESSION_INDEX_INVALID');
        this.saved[key] = row;
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  _guard() {
    if (this.closed) throw fail('CODEX_RUNTIME_CLOSED');
    if (this.fault) throw fail('CODEX_SESSION_COMMIT_UNKNOWN');
    checkBeforeExecute({ beforeExecute: this.assertOpen });
  }
  _key(key) {
    if (typeof key !== 'string' || !key || key.length > 2000 || /[\x00-\x1f\x7f]/.test(key)) throw fail('CODEX_SESSION_KEY_INVALID');
    return hash(key);
  }
  _save() {
    const tmp = path.join(this.dir, '.codex-sessions-' + crypto.randomUUID());
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify({ schema: 1, sessions: this.saved }));
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, this.file);
      const parent = fs.openSync(this.dir, 'r'); try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    } catch (_) { this.fault = true; throw fail('CODEX_SESSION_COMMIT_UNKNOWN'); }
    finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch (_) {} }
  }
  run(options = {}) {
    let key, op;
    try {
      this._guard();
      if (!token(options.botId)) throw fail('CODEX_BOT_INVALID');
      if (this.stoppingHomes.has(options.codexHome?.id || options.homeId)) throw fail('CODEX_HOME_BUSY');
      key = options.sessionKey == null ? null : this._key(options.sessionKey);
      if (this.resettingBots.has(options.botId) || key && (this.active.has(key) || this.resetting.has(key))) throw fail('CODEX_SESSION_BUSY');
      const controller = new AbortController();
      op = { controller, key, botId: options.botId, homeId: options.codexHome?.id || options.homeId, completion: null };
      this.active.set(key || op, op);
    } catch (error) { return Promise.reject(error); }
    const opts = { ...options, ...(options.codexHome ? { codexHome: { ...options.codexHome } } : {}) };
    const abort = () => op.controller.abort();
    if (opts.signal?.aborted) abort(); else opts.signal?.addEventListener('abort', abort, { once: true });
    op.completion = this._run(opts, op).finally(() => {
      opts.signal?.removeEventListener('abort', abort); this.active.delete(key || op);
    });
    return op.completion;
  }
  // Project threads already durably own their native continuation and outcome.
  // Track their Home/process admission here without creating a second index.
  runThread(options = {}) {
    if (options.sessionKey != null) return Promise.reject(fail('CODEX_SESSION_KEY_INVALID'));
    return this.run({ ...options, externalContinuation: true });
  }
  async _run(opts, op) {
    const guard = () => { this._guard(); if (op.controller.signal.aborted) throw fail('ABORTED'); checkBeforeExecute({ signal: op.controller.signal, beforeExecute: opts.beforeExecute }); };
    guard();
    const id = opts.codexHome?.id || opts.homeId;
    if (typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) throw fail('CODEX_HOME_REQUIRED');
    const resolved = await this.resolveHome(id); guard();
    const home = validateCodexHome(resolved);
    if (home.id !== id || opts.codexHome && (opts.codexHome.path !== home.path || opts.codexHome.identity !== home.identity || opts.codexHome.credentialStore !== home.credentialStore)) throw fail('CODEX_HOME_CHANGED');
    if (opts.codexHomeIdentity !== undefined && opts.codexHomeIdentity !== home.identity) throw fail('CODEX_HOME_CHANGED');
    const runtimeAuthorization = this.prepareRuntime ? require('./codex-plan-runtime').planRuntime(await this.prepareRuntime(id), home) : null;
    guard(); runtimeAuthorization?.guard();
    const bin = fs.realpathSync(opts.bin), cwd = fs.realpathSync(opts.cwd);
    const previous = op.key ? this.saved[op.key] : null;
    if (previous && (previous.homeId !== id || previous.homeIdentity !== home.identity || previous.home !== home.path || previous.bin !== bin || previous.cwd !== cwd || previous.botId !== opts.botId)) throw fail('CODEX_SESSION_ENVIRONMENT_CHANGED');
    if (previous?.status === 'unknown') throw fail('CODEX_SESSION_OUTCOME_UNKNOWN');
    let dispatched = false, attached = false, attachedSession, attachedEnvironment;
    const saveSession = result => {
      if (!token(result?.sessionId) || !/^[a-f0-9]{64}$/.test(result.environmentIdentity || '')) throw fail('CODEX_SESSION_EVIDENCE_INVALID');
      if (previous && (result.sessionId !== previous.nativeSessionId || result.environmentIdentity !== previous.nativeEnvironmentIdentity)) throw fail('CODEX_SESSION_ENVIRONMENT_CHANGED');
      if (op.key) {
        this.saved[op.key] = { botId: opts.botId, homeId: home.id, homeIdentity: home.identity, home: home.path,
          bin, cwd, nativeSessionId: result.sessionId, nativeEnvironmentIdentity: result.environmentIdentity, status: dispatched ? 'unknown' : 'idle' };
        this._save();
      }
      attachedSession = result.sessionId; attachedEnvironment = result.environmentIdentity; attached = true;
    };
    try {
      const result = await this.runTurn({ ...opts, bin, cwd, codexHome: home, runtimeAuthorization, signal: op.controller.signal,
        beforeExecute: () => { guard(); runtimeAuthorization?.guard(); },
        continuation: !op.key && opts.externalContinuation ? opts.continuation : undefined,
        previousLink: previous ? { nativeSessionId: previous.nativeSessionId, nativeEnvironmentIdentity: previous.nativeEnvironmentIdentity }
          : !op.key && opts.externalContinuation ? opts.previousLink : undefined,
        onSession: async result => { guard(); saveSession(result); await opts.onSession?.(result); guard(); },
        onDispatch: async () => {
          guard(); if (!attached) throw fail('CODEX_SESSION_EVIDENCE_REQUIRED');
          // Persist uncertainty before the adapter can write turn/start.
          dispatched = true;
          if (op.key) { this.saved[op.key].status = 'unknown'; this._save(); }
          await opts.onDispatch?.(); guard();
        } });
      guard();
      if (!attached || !dispatched || !result || result.sessionId !== attachedSession || result.environmentIdentity !== attachedEnvironment || result.nativeTurnStatus !== 'completed') throw fail('CODEX_RESULT_UNCONFIRMED');
      if (op.key) { this.saved[op.key].status = 'idle'; this._save(); }
      return result;
    } catch (error) {
      // Only a protocol terminal receipt proves that a rejected turn settled.
      if (op.key && dispatched && error.outcomeUnknown === false && ['failed', 'interrupted'].includes(error.nativeTurnStatus) && error.nativeEvidence?.sessionId === attachedSession && error.nativeEvidence?.environmentIdentity === attachedEnvironment) {
        this.saved[op.key].status = 'idle'; this._save();
      }
      throw error;
    }
  }
  async reset(sessionKey) {
    this._guard(); const key = this._key(sessionKey), active = this.active.get(key);
    if (this.resetting.has(key)) throw fail('CODEX_SESSION_BUSY');
    this.resetting.add(key);
    try {
      active?.controller.abort(); if (active) await active.completion.catch(() => {});
      delete this.saved[key]; this._save(); return true;
    } finally { this.resetting.delete(key); }
  }
  async resetBot(botId, { preserveIdle = false } = {}) {
    this._guard(); const active = [...this.active.values()].filter(op => op.botId === botId);
    if (this.resettingBots.has(botId)) throw fail('CODEX_SESSION_BUSY');
    this.resettingBots.add(botId);
    try {
      active.forEach(op => op.controller.abort()); await Promise.all(active.map(op => op.completion.catch(() => {})));
      for (const [key, row] of Object.entries(this.saved)) if (row.botId === botId && !(preserveIdle === true && row.status === 'idle')) delete this.saved[key];
      this._save(); return true;
    } finally { this.resettingBots.delete(botId); }
  }
  activeForHome(id) { return [...this.active.values()].filter(op => op.homeId === id).length; }
  // Signing out revokes active processes, but is not an instruction to discard
  // conversation receipts or silently make an uncertain turn replayable.
  stopHome(id) {
    if (this.stoppingHomes.has(id)) return this.stoppingHomes.get(id);
    const active = [...this.active.values()].filter(op => op.homeId === id);
    const stopping = Promise.all(active.map(op => op.completion.catch(() => {})))
      .finally(() => this.stoppingHomes.delete(id));
    this.stoppingHomes.set(id, stopping);
    active.forEach(op => op.controller.abort());
    return stopping;
  }
  status() { return { active: this.active.size, sessions: Object.keys(this.saved).length, unknown: Object.values(this.saved).filter(row => row.status === 'unknown').length, closed: this.closed }; }
  async closeAll() {
    this.closed = true; const active = [...this.active.values()]; active.forEach(op => op.controller.abort());
    await Promise.all(active.map(op => op.completion.catch(() => {})));
  }
}
module.exports = { CodexHomeRuntime };
