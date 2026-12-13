'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChatGPTPlanStore } = require('./chatgpt-plan-store');
const { ChatGPTPlanAuth } = require('./chatgpt-plan-auth');
const { ChatGPTPlanHomes } = require('./chatgpt-plan-homes');
const { ChatGPTPlanDirectRuntime } = require('./chatgpt-plan-direct');
const planProvider = require('./chatgpt-plan-provider');
const failure = code => Object.assign(new Error(code), { code });

// The sidecar is deliberately outside business-profile exports. Merely opening
// the Home picker does not create a credential file or initialize a registration.
class ChatGPTPlanHost {
  constructor({ directory, safeStorage, managedRoot, resolveHome, assertOpen = () => {}, beforeMutation = () => {},
    isHomeBusy = () => false, stopHome = async () => {}, openExternal, onChanged = () => {}, captureSignInWindow, fetchImpl } = {}) {
    if (!path.isAbsolute(directory || '') || !safeStorage) throw failure('CHATGPT_HOST_REQUIRED');
    Object.assign(this, { directory, safeStorage, assertOpen, onChanged, captureSignInWindow });
    this.closed = false; this.opened = false; this.fault = null;
    this.store = new ChatGPTPlanStore({ directory,
      encrypt: text => { this.encryption(); return safeStorage.encryptString(text); },
      decrypt: bytes => { this.encryption(); return safeStorage.decryptString(bytes); } });
    this.auth = new ChatGPTPlanAuth({ store: this.store, openExternal, ...(fetchImpl ? { fetchImpl } : {}),
      onChange: () => onChanged(), stopRequests: id => this.stopRequests(id) });
    this.homes = new ChatGPTPlanHomes({ auth: this.auth, managedRoot, resolveHome, beforeMutation, isHomeBusy, stopHome,
      assertOpen: () => this.check() });
    this.direct = new ChatGPTPlanDirectRuntime({ auth: this.auth, check: () => this.check(), ...(fetchImpl ? { fetchImpl } : {}) });
  }
  supportsEncryption() {
    // Capability only: probing the macOS keychain may prompt or block the main
    // thread. A read-only native Home list must not initialize secure storage.
    return ['isEncryptionAvailable', 'encryptString', 'decryptString'].every(key => typeof this.safeStorage[key] === 'function');
  }
  encryption() {
    if (!this.supportsEncryption() || this.safeStorage.isEncryptionAvailable() !== true ||
        this.safeStorage.getSelectedStorageBackend?.() === 'basic_text') throw failure('CHATGPT_STORE_UNAVAILABLE');
  }
  check() {
    const allowed = this.assertOpen();
    if (allowed === false || allowed && typeof allowed.then === 'function') throw failure('CHATGPT_CLOSED');
    if (this.closed) throw failure('CHATGPT_CLOSED');
    if (this.fault) throw this.fault;
    if (this.opened) {
      try { this.store.guard(); if (!fs.lstatSync(this.store.file).isFile()) throw failure('CHATGPT_STORE_UNAVAILABLE'); }
      catch (_) { this.failStore(); throw this.fault; }
    }
  }
  failStore() {
    if (this.fault) return;
    this.fault = failure('CHATGPT_STORE_UNAVAILABLE');
    Promise.resolve().then(() => this.stopRequests(null)).catch(() => {});
    try { this.onChanged(); } catch (_) {}
  }
  async load(create = false) {
    this.check();
    if (this.opening) { await this.opening; this.check(); return true; }
    let exists;
    try { fs.lstatSync(this.directory); exists = true; }
    catch (error) { if (error.code !== 'ENOENT') { this.failStore(); throw this.fault; } exists = false; }
    if (!exists && !create) return false;
    this.encryption();
    if (exists) {
      // Losing the association file is not permission to classify every Home
      // as native. Recovery must restore the existing sidecar explicitly.
      try { if (!fs.lstatSync(this.store.file).isFile()) throw failure('CHATGPT_STORE_UNAVAILABLE'); }
      catch (_) { this.failStore(); throw this.fault; }
    }
    this.opening = this.auth.open().then(() => { this.opened = true; this.check(); });
    try { await this.opening; return true; }
    catch (_) { this.failStore(); throw this.fault; }
  }
  async snapshot() {
    try {
      const loaded = await this.load();
      return { available: this.supportsEncryption(), encryption: loaded ? 'available' : 'unchecked',
        ...(loaded ? this.auth.snapshot() : { accounts: [], login: { status: 'idle' } }) };
    } catch (error) { return { available: false, encryption: 'unavailable', ...this.auth.snapshot(), error: error.code || 'CHATGPT_STORE_UNAVAILABLE' }; }
  }
  async describeHome(homeId, home) {
    const loaded = await this.load();
    const described = loaded ? await this.homes.describeHome(homeId) : { authKind: 'native-codex', home: home || await this.homes.resolve(homeId) };
    let planEligible = false;
    if (described.authKind === 'native-codex' && this.supportsEncryption()) {
      try { this.homes.freshHome(described.home); planEligible = true; } catch (_) {}
    }
    const snapshot = this.auth.snapshot();
    return { ...described, planEligible,
      ...(described.authKind === 'chatgpt-plan' ? {
        planAccount: snapshot.accounts.find(row => row.id === described.accountId) || null
      } : {}),
      ...(this.auth.loginHomeId === homeId ? { planLogin: snapshot.login } : {}) };
  }
  async prepareRuntime(homeId) {
    if (!await this.load()) return { authKind: 'native-codex' };
    return this.homes.prepareRuntime(homeId);
  }
  async signIn(homeId, options) { await this.load(true); return this.homes.signIn(homeId, options); }
  async cancelSignIn(homeId) { if (!await this.load()) throw failure('CHATGPT_LOGIN_NOT_PENDING'); return this.homes.cancelSignIn(homeId); }
  async signOut(homeId) { if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED'); return this.homes.signOut(homeId); }
  async models(homeId) { if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED'); return this.homes.models(homeId); }
  async acknowledge(homeId) { if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED'); return this.homes.acknowledge(homeId); }
  async manageUsage() { this.check(); return this.auth.manageUsage(); }
  async stopRequests(accountId) {
    const results = await Promise.allSettled([this.homes.stopRequests(accountId), this.direct.stopRequests(accountId)]);
    if (results.some(result => result.status === 'rejected')) throw failure('CHATGPT_REQUEST_STOP_FAILED');
  }
  async directAccounts() {
    const value = await this.snapshot();
    const accounts = (value.accounts || []).filter(row => !row.codexHomeId).map(row => ({ ...row, providerId: planProvider.PREFIX + row.id }));
    return { available: value.available, ok: value.ok !== false, accounts,
      login: this.auth.loginHomeId ? { status: 'idle' } : value.login,
      ...(value.error ? { error: value.error } : {}) };
  }
  async directSignIn({ accountId, consent = false } = {}) {
    await this.load(true);
    if (accountId !== undefined) {
      this.direct.assertAccount(accountId);
      if (this.direct.hasActive(accountId)) throw failure('CHATGPT_ACCOUNT_BUSY');
    }
    await this.auth.signIn({ accountId, consent, onSignedIn: this.captureSignInWindow?.() });
    return this.directAccounts();
  }
  async directCancelSignIn() {
    if (!await this.load() || !this.auth.pending || this.auth.pending.homeBinding) throw failure('CHATGPT_LOGIN_NOT_PENDING');
    this.auth.cancelSignIn(); return this.directAccounts();
  }
  async directSignOut(accountId) {
    if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED');
    this.direct.assertAccount(accountId); await this.auth.signOut(accountId); return this.directAccounts();
  }
  async directModels(accountId) {
    if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED');
    this.direct.assertAccount(accountId);
    const catalog = await this.auth.models(accountId);
    this.direct.assertAccount(accountId);
    return catalog;
  }
  async directAcknowledge(accountId) {
    if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED');
    this.direct.assertAccount(accountId); await this.auth.acknowledge(accountId); return this.directAccounts();
  }
  // Account/model preflight returns a non-secret identity pinned to this
  // authorization epoch. The bearer stays inside the auth host closure.
  async prepareDirectSource(providerId, model, signal) {
    const accountId = planProvider.accountIdOf(providerId);
    if (!accountId || !planProvider.validModel(model)) throw failure('CHATGPT_SOURCE_INVALID');
    if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED');
    signal?.throwIfAborted();
    this.direct.assertAccount(accountId);
    const lease = await this.auth.access(accountId);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (lease.accountId !== accountId) throw failure('CHATGPT_ACCOUNT_CHANGED');
      this.direct.assertAccount(accountId);
      this.auth.assertAccess(lease);
    };
    assertCurrent();
    const catalog = await this.auth.models(accountId);
    assertCurrent();
    planProvider.assertCatalogModel(catalog, accountId, model);
    return { modelSource: planProvider.assertPrepared({ kind:'chatgpt-plan', accountId,
      authorizationIdentity: lease.authorizationIdentity, authEpoch: lease.authEpoch }, providerId, model), assertCurrent };
  }
  // Trusted executor entry only. No renderer-supplied model callback or tool
  // dependencies should ever be accepted from the account-management IPC.
  async runDirectAgent(request) {
    if (!await this.load()) throw failure('CHATGPT_SIGN_IN_REQUIRED');
    return this.direct.run(request);
  }
  isBusy() { return this.direct.hasActive() || !!this.auth.pending || this.auth.operations.size > 0 || this.auth.refreshes.size > 0 || this.homes.claims.size > 0; }
  async close() { this.closed = true; await this.direct.close(); await this.auth.close(); }
}

module.exports = { ChatGPTPlanHost };
