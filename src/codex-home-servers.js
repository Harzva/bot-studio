'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CodexAppServerClient, sanitizeAccount } = require('./codex-app-server');
const { checkBeforeExecute, normalizeMcpServers } = require('./agents');
const failure = code => Object.assign(new Error(code), { code });
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,240}$/.test(id);
// Browser OAuth uses a fixed callback port. Hold the lease until completion,
// cancellation or owned process shutdown, including across pool instances.
let loginOwner = null;

function identityFor(target, directory) {
  try {
    const realpath = fs.realpathSync(path.resolve(target));
    const stat = fs.statSync(realpath);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw failure('CODEX_HOME_IDENTITY_CHANGED');
    return { realpath, dev: stat.dev, ino: stat.ino,
      ...(!directory ? { size: stat.size, mtimeMs: stat.mtimeMs } : {}) };
  } catch (_) { throw failure(directory ? 'CODEX_HOME_IDENTITY_CHANGED' : 'CODEX_BINARY_CHANGED'); }
}
const sameIdentity = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fingerprint = value => JSON.stringify(value ?? null);

function homeServerEnv(source, home) {
  const env = {};
  for (const [key, value] of Object.entries(source || {})) {
    // No ambient provider credentials, alternate auth endpoint, config overlay
    // or SQLite override may silently select a different account/home.
    if (/AUTH|TOKEN|SECRET|API_?KEY|BASE_?URL|ENDPOINT|PASSWORD|CREDENTIAL|ACCESS_KEY|PRIVATE_KEY/i.test(key) ||
        /^CODEX_(HOME|SQLITE|CONFIG|PROFILE)/i.test(key) || /^SQLITE_HOME/i.test(key) || /^OPENAI_/i.test(key)) continue;
    if (typeof value === 'string') env[key] = value;
  }
  env.CODEX_HOME = home;
  env.CODEX_SQLITE_HOME = home;
  return env;
}

class CodexHomeServerPool {
  constructor({ resolveHome, resolveBinary, envFactory = () => process.env, beforeExecute,
    assertOpen, Client = CodexAppServerClient, onChanged, mcpServers = [] } = {}) {
    if (typeof resolveHome !== 'function' || typeof resolveBinary !== 'function') throw failure('CODEX_HOME_RESOLVER_REQUIRED');
    Object.assign(this, { resolveHome, resolveBinary, envFactory, beforeExecute, assertOpen, Client, onChanged });
    this.mcpServers = normalizeMcpServers(mcpServers);
    this.entries = new Map(); this.pins = new Map(); this.claims = new Map(); this.closed = false;
    this.binaryPin = null; this.closePromise = null;
  }
  _guard(entry) {
    if (this.closed) throw failure('CODEX_HOME_POOL_CLOSED');
    if (this.assertOpen && this.assertOpen() === false) throw failure('CODEX_HOME_POOL_CLOSED');
    checkBeforeExecute({ beforeExecute: this.beforeExecute });
    if (entry && (this.entries.get(entry.id) !== entry || entry.stopping)) throw failure('CODEX_HOME_OPERATION_STALE');
    if (entry?.homePin && !sameIdentity(identityFor(entry.path, true), entry.homePin)) throw failure('CODEX_HOME_IDENTITY_CHANGED');
    if (this.binaryPin && !sameIdentity(identityFor(this.binaryPin.realpath, false), this.binaryPin)) throw failure('CODEX_BINARY_CHANGED');
  }
  async _validate(entry) {
    if (!entry) throw failure('CODEX_HOME_OPERATION_STALE');
    this._guard(entry);
    const home = await this.resolveHome(entry.id);
    this._guard(entry);
    if (!home || home.id !== entry.id || typeof home.path !== 'string' ||
        !sameIdentity(identityFor(home.path, true), entry.homePin) || fingerprint(home.identity) !== entry.resolverIdentity ||
        (home.credentialStore || null) !== entry.credentialStore) throw failure('CODEX_HOME_IDENTITY_CHANGED');
    const binary = await this.resolveBinary();
    this._guard(entry);
    const bin = typeof binary === 'string' ? binary : binary?.path;
    if (typeof bin !== 'string' || !sameIdentity(identityFor(bin, false), this.binaryPin)) throw failure('CODEX_BINARY_CHANGED');
  }
  _emit() {
    try { this.onChanged?.(this.status()); } catch (_) {}
  }
  _row(entry) {
    let state = entry.state;
    if (entry.client?.terminalError || entry.client?.closed) state = entry.stopping ? 'stopped' : 'failed';
    return { id: entry.id, state, pid: state === 'running' ? entry.client?.child?.pid || null : null,
      account: entry.account ? { ...entry.account } : null,
      login: { status: state === 'failed' && ['starting', 'pending', 'canceling'].includes(entry.loginStatus) ? 'failed' : entry.loginStatus || 'idle' } };
  }
  status() { return [...this.entries.values()].map(entry => this._row(entry)); }
  async start(id) {
    if (!validId(id)) throw failure('CODEX_HOME_ID_INVALID');
    this._guard();
    const existing = this.entries.get(id);
    if (existing) {
      if (existing.stopping) throw failure('CODEX_HOME_OPERATION_STALE');
      await existing.starting;
      try { await this._validate(existing); } catch (error) { await this.stop(id); throw error; }
      if (existing.client?.closed || existing.client?.terminalError) throw failure('CODEX_HOME_SERVER_FAILED');
      return this._row(existing);
    }
    const entry = { id, state: 'starting', account: null, loginStatus: 'idle', stopping: false };
    this.entries.set(id, entry);
    entry.starting = this._start(entry);
    this._emit();
    await entry.starting;
    this._guard(entry);
    return this._row(entry);
  }
  async _start(entry) {
    try {
      const home = await this.resolveHome(entry.id);
      this._guard(entry);
      if (!home || home.id !== entry.id || typeof home.path !== 'string' ||
          ![undefined, 'file'].includes(home.credentialStore)) throw failure('CODEX_HOME_INVALID');
      const homePin = identityFor(home.path, true);
      const resolverIdentity = fingerprint(home.identity);
      const previous = this.pins.get(entry.id);
      const credentialStore = home.credentialStore || null;
      if (previous && (!sameIdentity(previous.homePin, homePin) || previous.resolverIdentity !== resolverIdentity || previous.credentialStore !== credentialStore)) throw failure('CODEX_HOME_IDENTITY_CHANGED');
      const physical = homePin.dev + ':' + homePin.ino;
      if (this.claims.has(physical) && this.claims.get(physical) !== entry.id) throw failure('CODEX_HOME_ALIAS');
      Object.assign(entry, { path: homePin.realpath, homePin, resolverIdentity, credentialStore });
      this.pins.set(entry.id, { homePin, resolverIdentity, credentialStore }); this.claims.set(physical, entry.id);
      const binary = await this.resolveBinary();
      this._guard(entry);
      const bin = typeof binary === 'string' ? binary : binary?.path;
      if (typeof bin !== 'string') throw failure('CODEX_BINARY_INVALID');
      const binaryPin = identityFor(bin, false);
      if (this.binaryPin && !sameIdentity(binaryPin, this.binaryPin)) throw failure('CODEX_BINARY_CHANGED');
      this.binaryPin = binaryPin;
      const source = await this.envFactory({ id: entry.id, path: entry.path });
      await this._validate(entry);
      entry.client = new this.Client({ bin: binaryPin.realpath, cwd: entry.path,
        env: homeServerEnv(source, entry.path), ...(credentialStore ? { credentialStore } : {}),
        mcpServers: this.mcpServers, beforeExecute: () => { this._guard(entry); return true; },
        onAccountNotification: event => this._notification(entry, event) });
      await entry.client.initialize();
      await this._validate(entry);
      entry.state = 'running'; this._emit();
    } catch (error) {
      entry.state = 'failed';
      await entry.client?.close().catch(() => {});
      this._releaseLogin(entry); this._emit();
      throw error;
    }
  }
  async _operation(id, execute) {
    let entry;
    try {
      const starting = this.start(id);
      entry = this.entries.get(id);
      await starting;
      await this._validate(entry);
      const result = await execute(entry);
      await this._validate(entry);
      return result;
    } catch (error) {
      // A lost identity revokes this owned connection, including late results.
      if (['CODEX_HOME_IDENTITY_CHANGED', 'CODEX_BINARY_CHANGED'].includes(error.code)) await this.stop(id);
      if (entry && (entry.client?.terminalError || entry.client?.closed)) {
        entry.state = 'failed'; entry.loginStatus = entry.loginStatus === 'pending' ? 'failed' : entry.loginStatus;
        this._releaseLogin(entry); this._emit();
      }
      throw error;
    }
  }
  readAccount(id) {
    return this._operation(id, async entry => {
      const result = sanitizeAccount(await entry.client.readAccount());
      await this._validate(entry);
      entry.account = result.account;
      if (result.account && entry.loginStatus === 'idle') entry.loginStatus = 'completed';
      this._emit(); return { account: result.account ? { ...result.account } : null, requiresOpenaiAuth: result.requiresOpenaiAuth };
    });
  }
  login(id, { type } = {}) {
    if (!['chatgpt', 'chatgptDeviceCode'].includes(type)) return Promise.reject(failure('CODEX_LOGIN_TYPE_INVALID'));
    return this._operation(id, async entry => {
      const owner = loginOwner;
      if (owner && (owner.entry.client?.terminalError || owner.entry.client?.closed)) {
        await owner.entry.client.close();
        owner.entry.state = 'failed'; owner.entry.loginStatus = 'failed';
        owner.pool._releaseLogin(owner.entry); owner.pool._emit();
        await this._validate(entry);
      }
      if (loginOwner) throw failure('CODEX_LOGIN_BUSY');
      const lease = { pool: this, entry };
      loginOwner = lease; entry.loginLease = lease; entry.loginStatus = 'starting';
      // Notifications can arrive before the login/start RPC response.
      entry.loginCompletions = new Map(); this._emit();
      try {
        const result = await entry.client.login({ type });
        await this._validate(entry);
        entry.loginId = result.loginId;
        entry.loginStatus = 'pending';
        const completion = entry.loginCompletions.get(result.loginId);
        entry.loginCompletions.clear();
        if (completion) this._completeLogin(entry, completion);
        this._emit();
        // Only this direct human operation may receive a login URL/code.
        return result;
      } catch (error) {
        entry.loginStatus = 'failed';
        // An uncertain dispatch may own the callback listener: close first.
        await entry.client.close().catch(() => {});
        entry.state = 'failed'; this._releaseLogin(entry); this._emit(); throw error;
      }
    });
  }
  _notification(entry, event) {
    try { this._guard(entry); } catch (_) { return; }
    if (event.method === 'account/login/completed') {
      if (entry.loginStatus === 'starting') {
        if (entry.loginCompletions.size < 8) entry.loginCompletions.set(event.loginId, event);
      } else if (['pending', 'canceling'].includes(entry.loginStatus) && event.loginId === entry.loginId) this._completeLogin(entry, event);
    } else if (event.method === 'account/updated' && event.authMode !== 'chatgpt') {
      entry.account = event.authMode === 'apikey' ? { type: 'apiKey' } : null;
    } else if (event.method === 'account/updated' && event.authMode === 'chatgpt') {
      // Email is refreshed only through an explicit account/read operation.
      entry.account = { type: 'chatgpt', ...(event.planType ? { planType: event.planType } : {}) };
    }
    this._emit();
  }
  _completeLogin(entry, event) {
    entry.loginStatus = event.success ? 'completed' : 'failed';
    entry.loginId = null; this._releaseLogin(entry);
  }
  _releaseLogin(entry) {
    if (loginOwner === entry.loginLease) loginOwner = null;
    entry.loginLease = null;
  }
  async cancelLogin(id) {
    const starting = this.start(id);
    const entry = this.entries.get(id);
    await starting;
    await this._validate(entry);
    if (entry.loginStatus === 'starting') {
      // No native loginId yet: revoke the owned connection so a late response
      // cannot survive cancellation or release its browser-port lease early.
      await this.stop(id);
      return { status: 'canceled' };
    }
    return this._operation(id, async current => {
      if (current.loginStatus !== 'pending' || !current.loginId) throw failure('CODEX_LOGIN_NOT_PENDING');
      const loginId = current.loginId;
      current.loginStatus = 'canceling'; this._emit();
      try {
        const result = await current.client.cancelLogin(loginId);
        await this._validate(current);
        if (current.loginStatus === 'canceling') {
          current.loginStatus = 'canceled'; current.loginId = null;
        }
        this._releaseLogin(current); this._emit(); return result;
      } catch (error) {
        await current.client.close().catch(() => {});
        current.state = 'failed'; current.loginStatus = 'failed';
        this._releaseLogin(current); this._emit(); throw error;
      }
    });
  }
  async stop(id) {
    if (!validId(id)) throw failure('CODEX_HOME_ID_INVALID');
    const entry = this.entries.get(id);
    if (!entry) return { id, state: 'stopped' };
    if (entry.stoppingPromise) return entry.stoppingPromise;
    entry.stopping = true;
    entry.stoppingPromise = (async () => {
      // Revoke immediately; startup checks this flag after every await.
      await entry.starting?.catch(() => {});
      await entry.client?.close();
      this._releaseLogin(entry); entry.state = 'stopped';
      if (this.entries.get(id) === entry) this.entries.delete(id);
      this._emit(); return { id, state: 'stopped' };
    })();
    return entry.stoppingPromise;
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = Promise.all([...this.entries.keys()].map(id => this.stop(id))).then(() => undefined);
    return this.closePromise;
  }
}

module.exports = { CodexHomeServerPool, homeServerEnv };
