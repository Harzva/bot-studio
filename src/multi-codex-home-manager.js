'use strict';

const crypto = require('node:crypto');
const { CodexHomeBridge, homeDescriptor } = require('./codexhome-bridge');
const { CodexHomeServerPool } = require('./codex-home-servers');
const fail = (code, message) => Object.assign(new Error(message), { code });

// This is an account/Home adapter. ExecutorService remains the only BOT
// binding writer and admission boundary; no second task scheduler lives here.
class MultiCodexHomeManager {
  constructor({ home, bridge, pool, runtime, resolveBinary, getState, bindingForBot,
    bindBot, isBotBusy = () => false, assertOpen = () => {}, beforeMutation = () => {},
    onChanged = () => {}, env, userHome, registryPath, managedRoot } = {}) {
    Object.assign(this, { runtime, getState, bindingForBot, bindBot, isBotBusy, assertOpen, beforeMutation, onChanged });
    this.bridge = bridge || new CodexHomeBridge({ home, userHome, registryPath, managedRoot, env, assertOpen });
    this.pool = pool || new CodexHomeServerPool({ resolveHome: id => this.bridge.resolveHome(id), resolveBinary,
      ...(env ? { envFactory: () => env } : {}), assertOpen,
      onChanged: () => this.changed() });
    this.closed = false; this.loginStarting = new Set(); this.homeUsers = new Map();
  }
  check() { this.assertOpen(); if (this.closed) throw fail('CODEXHOME_CLOSED', 'Codex Home 管理器已关闭。'); }
  changed() { try { this.onChanged(); } catch (_) {} }
  resolveHome(id) {
    this.check();
    if (this.loginStarting.has(id) || this.pool.status().some(row => row.id === id && ['starting', 'pending', 'canceling'].includes(row.login?.status))) {
      throw fail('CODEX_LOGIN_BUSY', '此 Home 正在登录，请完成或取消后再执行任务。');
    }
    return this.bridge.resolveHome(id);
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
    return this.bridge.isBusy() || this.loginStarting.size > 0 || this.homeUsers.size > 0 ||
      this.pool.status().some(row => row.state === 'starting' || ['starting', 'pending', 'canceling'].includes(row.login?.status));
  }
  async choices() {
    this.check();
    if (!this.bridge.available()) return [];
    const { homes } = await this.bridge.list(); this.check();
    return homes.filter(row => row.available).flatMap(row => {
      try { return [{ ...homeDescriptor(row, this.bridge.managedRoot), label: row.label, alias: row.alias }]; }
      catch (_) { return []; }
    });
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
    this.check();
    return { available, version: '0.3.0-alpha.1', registryPath: this.bridge.registryPath, homes,
      servers: this.pool.status(), bots: this.botRows(),
      runs: homes.map(home => ({ homeId: home.id, active: this.activeForHome(home.id) })),
      ...(error ? { error } : {}) };
  }
  async action(action, input = {}) {
    this.check();
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw fail('CODEXHOME_INVALID_INPUT', '操作参数无效。');
    const fields = { status: [], scan: [], plan: ['kind', 'alias', 'label', 'path'], apply: ['planId'],
      start: ['homeId'], stop: ['homeId'], refreshAccount: ['homeId'], login: ['homeId', 'type'],
      cancelLogin: ['homeId'], bind: ['botId', 'homeId', 'expectedRevision', 'model'] }[action];
    if (typeof action !== 'string' || !Array.isArray(fields) || Reflect.ownKeys(input).some(key => !fields.includes(key) || Object.getOwnPropertyDescriptor(input, key).get || Object.getOwnPropertyDescriptor(input, key).set)) throw fail('CODEXHOME_INVALID_INPUT', '不支持的 Codex Home 操作。');
    if (!['status', 'scan'].includes(action)) this.beforeMutation();
    let result;
    switch (action) {
      case 'status': return { ok: true, status: await this.status() };
      case 'scan': return { ok: true, candidates: await this.bridge.scan() };
      case 'plan': result = { plan: await this.bridge.plan(input) }; break;
      case 'apply': result = await this.bridge.apply(input.planId); break;
      case 'start': result = { server: await this.pool.start(input.homeId) }; break;
      case 'stop':
        if (this.activeForHome(input.homeId)) throw fail('CODEX_HOME_BUSY', '此 Home 正在执行任务或使用终端，请先停止任务并关闭相关终端。');
        await this.pool.stop(input.homeId); result = {}; break;
      case 'refreshAccount': result = await this.pool.readAccount(input.homeId); break;
      case 'login':
        if (this.activeForHome(input.homeId)) throw fail('CODEX_HOME_BUSY', '此 Home 正在执行任务或使用终端，请完成或关闭后再登录。');
        if (this.loginStarting.has(input.homeId)) throw fail('CODEX_LOGIN_BUSY', '此 Home 正在发起登录。');
        this.loginStarting.add(input.homeId);
        try { result = { login: await this.pool.login(input.homeId, { type: input.type }) }; }
        finally { this.loginStarting.delete(input.homeId); }
        break;
      case 'cancelLogin': result = await this.pool.cancelLogin(input.homeId); break;
      case 'bind': {
        const bot = this.getState?.().bots?.find(row => row.id === input.botId);
        if (!bot || ['node', 'remote'].includes(bot.executionLocation)) throw fail('CODEX_HOME_BOT_INVALID', '请选择本机个人 BOT。');
        if (this.isBotBusy(bot.id)) throw fail('CODEX_HOME_BOT_BUSY', 'BOT 正在执行任务，请先完成或停止。');
        await this.resolveHome(input.homeId); this.check(); this.beforeMutation();
        result = await this.bindBot({ botId: bot.id, executorId: 'agent:codex', transport: 'appserver',
          codexHomeId: input.homeId, expectedRevision: input.expectedRevision,
          model: input.model || '', requestId: crypto.randomUUID() });
        break;
      }
    }
    this.check(); this.changed();
    return { ok: true, ...result };
  }
  async close() {
    this.closed = true;
    // Account processes can finish their shutdown without the bridge resolver.
    const results = await Promise.allSettled([this.pool.close(), this.runtime?.closeAll()]);
    await this.bridge.close();
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  }
}

module.exports = { MultiCodexHomeManager };
