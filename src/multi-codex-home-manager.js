'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CodexHomeBridge, homeDescriptor } = require('./codexhome-bridge');
const { CodexHomeServerPool } = require('./codex-home-servers');
const fail = (code, message) => Object.assign(new Error(message), { code });

// This is an account/Home adapter. ExecutorService remains the only BOT
// binding writer and admission boundary; no second task scheduler lives here.
class MultiCodexHomeManager {
  constructor({ home, bridge, pool, runtime, resolveBinary, getState, bindingForBot,
    bindBot, isBotBusy = () => false, assertOpen = () => {}, beforeMutation = () => {},
    onChanged = () => {}, env, userHome, registryPath, managedRoot, plan } = {}) {
    Object.assign(this, { runtime, getState, bindingForBot, bindBot, isBotBusy, assertOpen, beforeMutation, onChanged });
    this.bridge = bridge || new CodexHomeBridge({ home, userHome, registryPath, managedRoot, env, assertOpen });
    this.planProvider = plan; this.planHost = null;
    this.pool = pool || new CodexHomeServerPool({ resolveHome: id => this.bridge.resolveHome(id), resolveBinary,
      ...(env ? { envFactory: () => env } : {}), assertOpen,
      prepareRuntime: id => this.prepareRuntime(id), onChanged: () => this.changed() });
    this.resolveBinary = resolveBinary || (() => this.pool.resolveBinary?.());
    this.closed = false; this.loginStarting = new Set(); this.homeUsers = new Map();
  }
  check() { this.assertOpen(); if (this.closed) throw fail('CODEXHOME_CLOSED', 'Codex Home 管理器已关闭。'); }
  changed() { try { this.onChanged(); } catch (_) {} }
  async runtimeStatus() {
    // Directory management is bundled; execution uses the same installed
    // binary resolver as the account pool. Status never starts that binary.
    try {
      const value = await this.resolveBinary();
      const selected = typeof value === 'string' ? value : value?.path;
      if (!selected || !path.isAbsolute(selected)) return { available: false };
      const binary = fs.realpathSync(selected);
      fs.accessSync(binary, fs.constants.X_OK);
      if (!fs.statSync(binary).isFile()) return { available: false };
      const source = /\/ChatGPT\.app\//.test(binary) ? 'chatgpt-desktop' :
        /\/Codex\.app\//.test(binary) ? 'codex-desktop' : 'local-cli';
      return { available: true, path: binary, source };
    } catch (_) { return { available: false }; }
  }
  async assertRuntime() {
    const runtime = await this.runtimeStatus(); this.check();
    if (!runtime.available) throw fail('CODEX_RUNTIME_UNAVAILABLE', '未找到可用的 Codex 程序；安装后可登录、绑定和执行任务。');
  }
  authorization() {
    if (!this.planHost && this.planProvider) this.planHost = this.planProvider();
    return this.planHost;
  }
  async describeHome(id, home) {
    return this.authorization() ? this.planHost.describeHome(id, home) : { authKind: 'native-codex', home, planEligible: false };
  }
  async prepareRuntime(id) {
    this.check(); return this.authorization() ? this.planHost.prepareRuntime(id) : { authKind: 'native-codex' };
  }
  async resolveHome(id) {
    this.check();
    if (this.loginStarting.has(id) || this.pool.status().some(row => row.id === id && ['starting', 'pending', 'canceling'].includes(row.login?.status))) {
      throw fail('CODEX_LOGIN_BUSY', '此 Home 正在登录，请完成或取消后再执行任务。');
    }
    const home = await this.bridge.resolveHome(id);
    const described = await this.describeHome(id, home); this.check();
    if (described.loginPending) throw fail('CHATGPT_LOGIN_BUSY', '此 Home 正在登录，请完成或取消后再执行任务。');
    return home;
  }
  reserveHome(id) {
    this.check();
    if (this.loginStarting.has(id) || this.pool.status().some(row => row.id === id && ['starting', 'pending', 'canceling'].includes(row.login?.status))) {
      throw fail('CODEX_LOGIN_BUSY', '此 Home 正在登录，请完成或取消后再打开终端。');
    }
    const lease = {}; this.homeUsers.set(lease, id);
    return { release: () => { this.homeUsers.delete(lease); this.changed(); } };
  }
  activeForHome(id) { return (this.runtime?.activeForHome(id) || 0) + [...this.homeUsers.values()].filter(value => value === id).length; }
  isBusy() {
    return this.bridge.isBusy() || this.loginStarting.size > 0 || this.homeUsers.size > 0 || this.planHost?.isBusy() ||
      this.pool.status().some(row => row.state === 'starting' || ['starting', 'pending', 'canceling'].includes(row.login?.status));
  }
  async choices() {
    this.check();
    if (!this.bridge.available() || !(await this.runtimeStatus()).available) return [];
    const { homes } = await this.bridge.list(); this.check();
    const choices = [];
    for (const row of homes.filter(value => value.available)) {
      try {
        const home = homeDescriptor(row, this.bridge.managedRoot);
        const described = await this.describeHome(row.id, home);
        if (!described.loginPending) choices.push({ ...home, label: row.label, alias: row.alias, authKind: described.authKind });
      } catch (_) {}
    }
    this.check(); return choices;
  }
  botRows() {
    return (this.getState?.().bots || []).filter(bot => !['node', 'remote'].includes(bot.executionLocation)).map(bot => {
      let binding;
      try { binding = this.bindingForBot(bot); } catch (_) { binding = null; }
      return { id: bot.id, name: bot.name || bot.id, binding, busy: !!this.isBotBusy(bot.id) };
    });
  }
  async status() {
    this.check();
    const available = this.bridge.available();
    let homes = [], error;
    if (available) {
      try { homes = (await this.bridge.list()).homes; }
      catch (e) { error = { code: e.code || 'CODEXHOME_READ_FAILED', message: e.message }; }
    }
    let plan = { available: false };
    if (this.authorization()) plan = await this.planHost.snapshot();
    homes = await Promise.all(homes.map(async home => {
      try {
        const described = await this.describeHome(home.id, homeDescriptor(home, this.bridge.managedRoot));
        return { ...home, authKind: described.authKind, planEligible: described.planEligible === true,
          ...(described.planAccount ? { planAccount: described.planAccount } : {}),
          ...(described.planLogin ? { planLogin: described.planLogin } : {}) };
      } catch (error) { return { ...home, authKind: 'unavailable', planEligible: false, authError: { code: error.code || 'CHATGPT_STORE_UNAVAILABLE' } }; }
    }));
    this.check();
    const runtime = await this.runtimeStatus(); this.check();
    return { available, version: '0.3.0-alpha.1', runtime, registryPath: this.bridge.registryPath, homes,
      plan: { available: plan.available && plan.ok !== false,
        ...(['unchecked', 'available', 'unavailable'].includes(plan.encryption) ? { encryption: plan.encryption } : {}),
        ...(plan.error ? { error: plan.error } : {}) },
      servers: this.pool.status(), bots: this.botRows(),
      runs: homes.map(home => ({ homeId: home.id, active: this.activeForHome(home.id) })),
      ...(error ? { error } : {}) };
  }
  async action(action, input = {}) {
    this.check();
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw fail('CODEXHOME_INVALID_INPUT', '操作参数无效。');
    const fields = { status: [], scan: [], plan: ['kind', 'alias', 'label', 'path'], apply: ['planId'],
      start: ['homeId'], stop: ['homeId'], refreshAccount: ['homeId'], login: ['homeId', 'type'],
      planSignIn: ['homeId', 'consent'], planCancelSignIn: ['homeId'], planSignOut: ['homeId'],
      planModels: ['homeId'], planAcknowledge: ['homeId'], planUsage: [],
      directPlanAccounts: [], directPlanSignIn: ['accountId', 'consent'], directPlanCancelSignIn: [],
      directPlanSignOut: ['accountId'], directPlanModels: ['accountId'], directPlanAcknowledge: ['accountId'],
      cancelLogin: ['homeId'], bind: ['botId', 'homeId', 'expectedRevision', 'model'] }[action];
    if (typeof action !== 'string' || !Array.isArray(fields) || Reflect.ownKeys(input).some(key => !fields.includes(key) || Object.getOwnPropertyDescriptor(input, key).get || Object.getOwnPropertyDescriptor(input, key).set)) throw fail('CODEXHOME_INVALID_INPUT', '不支持的 Codex Home 操作。');
    if (!['status', 'scan', 'directPlanAccounts'].includes(action)) this.beforeMutation();
    let result;
    switch (action) {
      case 'status': return { ok: true, status: await this.status() };
      case 'scan': return { ok: true, candidates: await this.bridge.scan() };
      case 'plan': result = { plan: await this.bridge.plan(input) }; break;
      case 'apply': result = await this.bridge.apply(input.planId); break;
      case 'start': await this.assertRuntime(); result = { server: await this.pool.start(input.homeId) }; break;
      case 'stop':
        if (this.activeForHome(input.homeId)) throw fail('CODEX_HOME_BUSY', '此 Home 正在执行任务或使用终端，请先停止任务并关闭相关终端。');
        await this.pool.stop(input.homeId); result = {}; break;
      case 'refreshAccount':
        await this.assertNative(input.homeId); await this.assertRuntime(); result = await this.pool.readAccount(input.homeId); break;
      case 'login':
        if (this.activeForHome(input.homeId)) throw fail('CODEX_HOME_BUSY', '此 Home 正在执行任务或使用终端，请完成或关闭后再登录。');
        if (this.loginStarting.has(input.homeId)) throw fail('CODEX_LOGIN_BUSY', '此 Home 正在发起登录。');
        this.loginStarting.add(input.homeId);
        try { await this.assertNative(input.homeId); await this.assertRuntime(); result = { login: await this.pool.login(input.homeId, { type: input.type }) }; }
        finally { this.loginStarting.delete(input.homeId); }
        break;
      case 'cancelLogin': await this.assertNative(input.homeId); result = await this.pool.cancelLogin(input.homeId); break;
      case 'directPlanAccounts': case 'directPlanSignIn': case 'directPlanCancelSignIn':
      case 'directPlanSignOut': case 'directPlanModels': case 'directPlanAcknowledge': {
        if (input.accountId !== undefined && (typeof input.accountId !== 'string' || !/^[a-f0-9]{12}$/.test(input.accountId)) ||
            input.consent !== undefined && typeof input.consent !== 'boolean') throw fail('CODEXHOME_INVALID_INPUT', '订阅账号参数无效。');
        const auth = this.authorization(); if (!auth) throw fail('CHATGPT_UNAVAILABLE', '订阅授权不可用。');
        const method = { directPlanAccounts: 'directAccounts', directPlanSignIn: 'directSignIn',
          directPlanCancelSignIn: 'directCancelSignIn', directPlanSignOut: 'directSignOut',
          directPlanModels: 'directModels', directPlanAcknowledge: 'directAcknowledge' }[action];
        const value = await auth[method](action === 'directPlanSignIn' ? input : input.accountId);
        result = action === 'directPlanModels' ? { accountId: value.accountId, models: value.models } : { directPlan: value };
        break;
      }
      case 'planSignIn': {
        if (input.consent !== undefined && typeof input.consent !== 'boolean') throw fail('CODEXHOME_INVALID_INPUT', '订阅同意参数无效。');
        if (this.activeForHome(input.homeId)) throw fail('CODEX_HOME_BUSY', '此 Home 正在执行任务或使用终端，请完成或关闭后再登录。');
        if (this.loginStarting.has(input.homeId)) throw fail('CODEX_LOGIN_BUSY', '此 Home 正在发起登录。');
        const auth = this.authorization(); if (!auth) throw fail('CHATGPT_UNAVAILABLE', '订阅授权不可用。');
        this.loginStarting.add(input.homeId);
        try { await this.pool.stop(input.homeId); result = { plan: await auth.signIn(input.homeId, { consent: input.consent === true }) }; }
        finally { this.loginStarting.delete(input.homeId); }
        break;
      }
      case 'planCancelSignIn': case 'planSignOut': case 'planModels': case 'planAcknowledge': case 'planUsage': {
        const auth = this.authorization(); if (!auth) throw fail('CHATGPT_UNAVAILABLE', '订阅授权不可用。');
        const method = { planCancelSignIn: 'cancelSignIn', planSignOut: 'signOut', planModels: 'models', planAcknowledge: 'acknowledge', planUsage: 'manageUsage' }[action];
        const value = await auth[method](input.homeId);
        result = action === 'planModels' ? { models: value.models } : action === 'planUsage' ? {} : { plan: value };
        break;
      }
      case 'bind': {
        const bot = this.getState?.().bots?.find(row => row.id === input.botId);
        if (!bot || ['node', 'remote'].includes(bot.executionLocation)) throw fail('CODEX_HOME_BOT_INVALID', '请选择本机个人 BOT。');
        if (this.isBotBusy(bot.id)) throw fail('CODEX_HOME_BOT_BUSY', 'BOT 正在执行任务，请先完成或停止。');
        await this.resolveHome(input.homeId); await this.assertRuntime(); this.check(); this.beforeMutation();
        result = await this.bindBot({ botId: bot.id, executorId: 'agent:codex', transport: 'appserver',
          codexHomeId: input.homeId, expectedRevision: input.expectedRevision,
          model: input.model || '', requestId: crypto.randomUUID() });
        break;
      }
    }
    this.check();
    // This inventory is also read in response to account changes. Sending
    // another change here creates a feedback loop across open windows.
    if (action !== 'directPlanAccounts') this.changed();
    return { ok: true, ...result };
  }
  async assertNative(id) {
    const home = await this.bridge.resolveHome(id), described = await this.describeHome(id, home);
    if (described.authKind !== 'native-codex') throw fail('CHATGPT_NATIVE_LOGIN_DISABLED', '此 Home 使用 Bot Studio 的 ChatGPT 订阅授权，请使用对应的登录入口。');
  }
  async close() {
    this.closed = true;
    // Account processes can finish their shutdown without the bridge resolver.
    const results = await Promise.allSettled([this.pool.close(), this.runtime?.closeAll(), this.planHost?.close()]);
    await this.bridge.close();
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  }
}

module.exports = { MultiCodexHomeManager };
