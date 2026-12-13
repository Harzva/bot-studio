'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { RESOURCE } = require('./chatgpt-plan-auth');
const fail = code => Object.assign(new Error(code), { code });
const validId = id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id);
const { productName, version } = require('../package.json');
// Machine-readable originator and human-readable registration title.
const CLIENT_INFO = Object.freeze({ name: productName.replace(/\s/g, ''), title: productName, version });
const PROVIDER_ARGS = Object.freeze([
  '-c', 'model_provider="openai_chatgpt_plan"',
  '-c', 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
  '-c', 'model_providers.openai_chatgpt_plan.base_url=' + JSON.stringify(RESOURCE),
  '-c', 'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
  '-c', 'model_providers.openai_chatgpt_plan.wire_api="responses"',
  '-c', 'model_providers.openai_chatgpt_plan.requires_openai_auth=false',
  '-c', 'model_providers.openai_chatgpt_plan.supports_websockets=false',
  // Installed Codex captures its own environment into shell_snapshots before
  // ordinary tool environment filtering. An OAuth bearer must never land there.
  '-c', 'features.shell_snapshot=false',
  '-c', 'features.shell_snapshot_v2=false',
  '-c', 'features.hooks=false',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.apps=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
  // Keep the plan process and its granted MCP transports private to this turn.
  '-c', 'features.mcp_connection_sharing=false',
  '-c', 'features.mcp_lazy_stdio_startup=false',
  '-c', 'features.mcp_shared_repl_cwd=false',
  '-c', 'features.skill_mcp_dependency_install=false',
  '-c', 'allow_login_shell=false',
  '-c', 'analytics.enabled=false',
  '-c', 'shell_environment_policy={inherit="all",ignore_default_excludes=false,filters={ACCESS_TOKEN="exclude"},experimental_use_profile=false}'
]);

// There is no Home registry here. The pinned upstream registry remains the
// authority for id -> path. OAuth records store only the physical association.
class ChatGPTPlanHomes {
  constructor({ auth, managedRoot, resolveHome, assertOpen = () => {}, beforeMutation = () => {},
    isHomeBusy = () => false, stopHome = async () => {} } = {}) {
    if (!auth || !path.isAbsolute(managedRoot || '') ||
        [resolveHome, assertOpen, beforeMutation, isHomeBusy, stopHome].some(fn => typeof fn !== 'function')) throw fail('CHATGPT_HOME_HOST_REQUIRED');
    Object.assign(this, { auth, managedRoot: path.resolve(managedRoot), resolveHome, assertOpen, beforeMutation, isHomeBusy, stopHome });
    this.claims = new Set();
  }
  check() {
    const result = this.assertOpen();
    if (result === false || result && typeof result.then === 'function') throw fail('CHATGPT_CLOSED');
    this.auth.check();
  }
  async resolve(homeId) {
    this.check(); if (!validId(homeId)) throw fail('CHATGPT_HOME_INVALID');
    const home = await this.resolveHome(homeId); this.check();
    if (home?.id !== homeId || !path.isAbsolute(home.path || '') || !/^\d+:\d+$/.test(home.identity || '')) throw fail('CHATGPT_HOME_INVALID');
    return { id: home.id, path: home.path, identity: home.identity, credentialStore: home.credentialStore };
  }
  guardHome(home, association) {
    this.check();
    try {
      const root = fs.lstatSync(this.managedRoot), stat = fs.lstatSync(home.path);
      if (home.credentialStore !== 'file' || path.dirname(home.path) !== this.managedRoot ||
          !root.isDirectory() || root.isSymbolicLink() || fs.realpathSync(this.managedRoot) !== this.managedRoot || root.uid !== process.getuid() ||
          !stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(home.path) !== home.path || stat.uid !== process.getuid() ||
          (stat.mode & 0o777) !== 0o700 || `${stat.dev}:${stat.ino}` !== home.identity ||
          association && (association.codexHomeId !== home.id || association.codexHomeIdentity !== home.identity)) throw fail('CHATGPT_HOME_CHANGED');
      // Never read or import a native credential, even if it was added later.
      try { fs.lstatSync(path.join(home.path, 'auth.json')); throw fail('CHATGPT_HOME_HAS_NATIVE_AUTH'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    } catch (error) {
      if (error.code?.startsWith('CHATGPT_')) throw error;
      throw fail('CHATGPT_HOME_CHANGED');
    }
  }
  freshHome(home) {
    this.guardHome(home);
    // New homes may contain the upstream skeleton. Anything else, including
    // existing session state, needs a different fresh Home, not destructive reset.
    for (const name of fs.readdirSync(home.path)) {
      const file = path.join(home.path, name), stat = fs.lstatSync(file);
      if (['hooks', 'rules', 'skills'].includes(name) && stat.isDirectory() && !stat.isSymbolicLink() && fs.readdirSync(file).length === 0) continue;
      if (name === 'config.toml' && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 16384) {
        const config = fs.readFileSync(file, 'utf8');
        // Accept comments and the explicit isolated credential-store setting.
        if (config.split(/\r?\n/).every(line => /^\s*(?:#.*|cli_auth_credentials_store\s*=\s*"file"\s*(?:#.*)?)?$/.test(line))) continue;
      }
      throw fail('CHATGPT_HOME_NOT_EMPTY');
    }
    this.guardHome(home);
  }
  async describeHome(homeId) {
    await this.auth.open(); this.check();
    if (this.claims.has(homeId)) throw fail('CHATGPT_ACCOUNT_BUSY');
    const home = await this.resolve(homeId), account = this.auth.accountForHome(homeId);
    const pending = this.auth.pending?.homeBinding?.codexHomeId === homeId ? this.auth.pending : null;
    if (!account && !pending) return { authKind: 'native-codex', home };
    this.guardHome(home, account?.homeBinding || pending.homeBinding);
    return { authKind: 'chatgpt-plan', home, accountId: account?.accountId || null,
      authorizationIdentity: account?.authorizationIdentity || null, loginPending: !!pending };
  }
  async mutate(homeId, action) {
    await this.auth.open(); this.check();
    if (!validId(homeId)) throw fail('CHATGPT_HOME_INVALID');
    if (this.claims.has(homeId)) throw fail('CHATGPT_ACCOUNT_BUSY');
    this.claims.add(homeId);
    try {
      const result = this.beforeMutation();
      if (result === false || result && typeof result.then === 'function') throw fail('CHATGPT_HOME_MUTATION_DENIED');
      const busy = this.isHomeBusy(homeId);
      if (busy && typeof busy.then === 'function' || busy) throw fail('CHATGPT_HOME_BUSY');
      const home = await this.resolve(homeId); this.check();
      if (this.isHomeBusy(homeId)) throw fail('CHATGPT_HOME_BUSY');
      return await action(home);
    } finally { this.claims.delete(homeId); }
  }
  signIn(homeId, { accountId, consent = false } = {}) {
    return this.mutate(homeId, async home => {
      const existing = this.auth.accountForHome(homeId);
      if (existing && accountId && existing.accountId !== accountId) throw fail('CHATGPT_HOME_ALREADY_ATTACHED');
      if (!existing) this.freshHome(home); else this.guardHome(home, existing.homeBinding);
      const binding = { codexHomeId: home.id, codexHomeIdentity: home.identity };
      return this.auth.signIn({ accountId: existing?.accountId || accountId, consent, homeBinding: binding,
        guard: () => { this.guardHome(home, binding); if (!existing) this.freshHome(home); } });
    });
  }
  attachHome(accountId, homeId) {
    return this.mutate(homeId, home => {
      const existing = this.auth.accountForHome(homeId);
      if (existing?.accountId === accountId) { this.guardHome(home, existing.homeBinding); return this.auth.snapshot(); }
      this.freshHome(home);
      return this.auth.attachHome(accountId, { codexHomeId: home.id, codexHomeIdentity: home.identity });
    });
  }
  async account(homeId) {
    const described = await this.describeHome(homeId);
    if (described.authKind !== 'chatgpt-plan' || !described.accountId) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    return described;
  }
  async models(homeId) { return this.auth.models((await this.account(homeId)).accountId); }
  async signOut(homeId) {
    await this.auth.open(); this.check();
    // Revocation remains available even if the Home was deleted or replaced.
    const account = this.auth.accountForHome(homeId);
    if (!account) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    return this.auth.signOut(account.accountId);
  }
  async acknowledge(homeId) { return this.auth.acknowledge((await this.account(homeId)).accountId); }
  cancelSignIn(homeId) {
    this.check();
    if (this.auth.pending?.homeBinding?.codexHomeId !== homeId) throw fail('CHATGPT_LOGIN_NOT_PENDING');
    return this.auth.cancelSignIn();
  }
  async stopRequests(accountId) {
    // Also works during a credential-store fault: snapshot contains no secrets
    // and must remain sufficient to stop every already-owned process.
    const homes = this.auth.snapshot().accounts.filter(row => !accountId || row.id === accountId).map(row => row.codexHomeId).filter(Boolean);
    const results = await Promise.allSettled(homes.map(homeId => this.stopHome(homeId)));
    if (results.some(result => result.status === 'rejected')) throw fail('CHATGPT_REQUEST_STOP_FAILED');
  }
  async prepareRuntime(homeId, { minimumValidityMs = 240000 } = {}) {
    const described = await this.describeHome(homeId);
    if (described.authKind === 'native-codex') return described;
    if (described.loginPending) throw fail('CHATGPT_LOGIN_BUSY');
    if (!described.accountId) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    const lease = await this.auth.access(described.accountId, { minimumValidityMs });
    const binding = { codexHomeId: described.home.id, codexHomeIdentity: described.home.identity };
    const guard = () => { this.guardHome(described.home, binding); this.auth.assertAccess(lease); };
    guard();
    const result = { ...described, authorizationIdentity: lease.authorizationIdentity, expiresAt: lease.expiresAt,
      providerArgs: [...PROVIDER_ARGS], clientInfo: { ...CLIENT_INFO }, guard,
      markUsed: () => { guard(); this.auth.markUsed(lease); } };
    // Main-process only. Accidental JSON logging of a runtime projection omits
    // the bearer secret. Never send this object through renderer IPC.
    Object.defineProperty(result, 'env', { value: Object.freeze({ ACCESS_TOKEN: lease.accessToken }), enumerable: false });
    return result;
  }
}

module.exports = { ChatGPTPlanHomes, PROVIDER_ARGS, CLIENT_INFO };
