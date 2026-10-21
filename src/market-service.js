'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { writeJson, validBotId } = require('./persistence');
const { createDshHost } = require('./dsh-host');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { describeAgentDriver } = require('./agent-driver');
const { INDEX, AWESOME, REVIEWED, reviewed, admission, pluginId } = require('./market-catalog');
const { publicFetch } = require('./market-network');
const { installInNode } = require('./market-install');
const fail = (message, code = 'MARKET_INVALID') => Object.assign(new Error(message), { code });

class MarketService {
  constructor({ dir, getBots = () => [], isBusy = () => false, fetchImpl = publicFetch, install = installInNode }) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(dir).root) throw fail('市场需要独立数据目录');
    this.dir = path.resolve(dir); this.rootDir = path.join(this.dir, 'dsh');
    this.marketDir = path.join(this.dir, 'market'); this.file = path.join(this.marketDir, 'installed.json');
    this.getBots = getBots; this.isBusy = isBusy; this.fetch = fetchImpl; this.installer = install;
    this.active = 0; this.pending = null; this.closing = false; this.abort = new AbortController(); this.cache = null;
  }
  async runtime() { return import(resolveDshRuntimeModule('@openbot/bot-agent-runtime')); }
  async market() {
    const { DshMarketplace } = await this.runtime();
    return new DshMarketplace({ indexes: [INDEX], storeRoot: path.join(this.marketDir, 'packages'), fetchImpl: this.fetch, timeoutMs: 120000 });
  }
  read() {
    for (const target of [this.dir, this.marketDir, path.join(this.marketDir, 'packages'), this.file, this.file + '.bak']) {
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw fail('市场资料路径无效');
    }
    if (!fs.existsSync(this.file)) return { schema: 1, receipts: [], audit: [] };
    if (fs.statSync(this.file).size > 1024 * 1024) throw fail('市场记录过大');
    let state;
    try { state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { throw fail('市场记录无法读取，请恢复备份'); }
    if (state.schema !== 1 || !Array.isArray(state.receipts) || state.receipts.length > 20 || !Array.isArray(state.audit)) throw fail('市场记录无效');
    const seen = new Set();
    for (const r of state.receipts) {
      const entry = reviewed(r.packageName, r.version), id = pluginId(r.packageName, r.version);
      if (r.integrity !== entry.versions[r.version] || seen.has(id)) throw fail('市场版本记录不匹配');
      seen.add(id);
    }
    return state;
  }
  save(state, event) {
    this.read(); // Fail closed on replaced files, never recover silently.
    state.audit = [...state.audit, { at: new Date().toISOString(), actor: 'desktop-user', ...event }].slice(-200);
    writeJson(this.file, state);
  }
  async catalog(state = this.read()) {
    if (!state.receipts.length) return [];
    const market = await this.market();
    return Promise.all(state.receipts.map(r => market.admit(r, admission(r.packageName, r.version))));
  }
  async profiles(state = this.read()) {
    const runtime = await this.runtime();
    return new runtime.BotProfileStore({ rootDir: this.rootDir, pluginCatalog: await this.catalog(state) });
  }
  async selections(state = this.read()) {
    if (!state.receipts.length || !fs.existsSync(this.rootDir)) return [];
    if (fs.lstatSync(this.rootDir).isSymbolicLink()) throw fail('Bot 资料路径无效');
    const profiles = await this.profiles(state), rows = [];
    for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!validBotId(entry.name) || !fs.existsSync(path.join(this.rootDir, entry.name, 'profile.json'))) continue;
      const profile = await profiles.get(entry.name);
      for (const selection of profile.configuration.plugins) rows.push({ botId: entry.name, ...selection });
    }
    return rows;
  }
  bot(botId, enabling = true) {
    const bot = this.getBots().find(bot => bot.id === botId);
    if (!validBotId(botId) || enabling && !bot) throw fail('找不到这个 Bot');
    if (enabling && (bot.agent?.id || bot.workspaceBinding || bot.executionLocation === 'node' || describeAgentDriver(bot.harness || undefined).id !== 'dsh')) {
      throw fail('此插件需要本机 DSH Bot；不会替换你的模型或执行框架', 'MARKET_BOT_INCOMPATIBLE');
    }
    if (enabling && !bot.toolsEnabled) throw fail('请先在 Bot 设置中开启工具权限', 'MARKET_TOOLS_DISABLED');
    if (this.isBusy(botId)) throw fail('Bot 正在执行任务，请结束后再调整插件', 'MARKET_BUSY');
    return bot;
  }
  mutate(fn) {
    if (this.closing || this.pending || this.active) return Promise.reject(fail('正在执行或维护插件，请稍后重试', 'MARKET_BUSY'));
    const promise = Promise.resolve().then(fn);
    this.pending = promise;
    return promise.finally(() => { if (this.pending === promise) this.pending = null; });
  }
  async discover({ refresh = false } = {}) {
    if (!refresh && this.cache && Date.now() - this.cache.at < 60000) return this.cache.value;
    const market = await this.market();
    const index = await market.list({ indexUrl: INDEX, signal: this.abort.signal });
    const entries = REVIEWED.map(entry => {
      const upstream = index.plugins.find(plugin => plugin.name === entry.packageName);
      const versions = (upstream?.versions || []).filter(v => v.compatible && v.source.type === 'npm' && Object.hasOwn(entry.versions, v.version)).map(v => v.version);
      return { packageName: entry.packageName, title: entry.title, description: entry.description, example: entry.example,
        license: entry.license, repository: entry.repository, versions, upstreamVersion: upstream?.versions[0]?.version || '', tool: entry.tool };
    });
    const value = { source: INDEX, total: index.plugins.length, indexSha256: index.indexSha256, entries, fetchedAt: new Date().toISOString() };
    this.cache = { at: Date.now(), value }; return value;
  }
  async status() {
    const state = this.read(), selections = await this.selections(state);
    return { installed: state.receipts.map(r => ({ packageName: r.packageName, version: r.version, id: pluginId(r.packageName, r.version),
      assigned: selections.filter(row => row.id === pluginId(r.packageName, r.version)).map(row => ({ botId: row.botId, enabled: row.enabled !== false })) })),
      entries: REVIEWED.map(e => ({ packageName: e.packageName, title: e.title, description: e.description, example: e.example,
        license: e.license, repository: e.repository, versions: [], upstreamVersion: '离线未检查', tool: e.tool })),
      bots: this.getBots().map(bot => ({ id: bot.id, name: bot.name, eligible: !bot.agent?.id && !bot.workspaceBinding && bot.executionLocation !== 'node' && describeAgentDriver(bot.harness || undefined).id === 'dsh' && !!bot.toolsEnabled,
        busy: this.isBusy(bot.id) })), busy: !!this.pending || this.active > 0 };
  }
  install({ packageName, version }) {
    return this.mutate(async () => {
      const entry = reviewed(packageName, version), state = this.read();
      const existing = state.receipts.find(r => r.packageName === packageName && r.version === version);
      if (existing) { await (await this.market()).verifyReceipt(existing); return { packageName, version, alreadyInstalled: true }; }
      const found = await this.discover({ refresh: true });
      if (!found.entries.find(e => e.packageName === packageName)?.versions.includes(version)) throw fail('所选版本已不在当前市场，请刷新');
      const receipt = await this.installer({ storeRoot: path.join(this.marketDir, 'packages'), packageName, version }, { signal: this.abort.signal });
      this.abort.signal.throwIfAborted();
      if (receipt.packageName !== packageName || receipt.version !== version || receipt.integrity !== entry.versions[version]) throw fail('安装版本与审阅内容不一致');
      await (await this.market()).admit(receipt, admission(packageName, version));
      state.receipts.push(receipt); this.save(state, { action: 'install', packageName, version });
      return { packageName, version };
    });
  }
  assign({ packageName, version, botId, enabled }) {
    return this.mutate(async () => {
      if (typeof enabled !== 'boolean') throw fail('请明确选择分配或取消分配');
      reviewed(packageName, version); this.bot(botId, enabled);
      const state = this.read(), id = pluginId(packageName, version);
      if (!state.receipts.some(r => r.packageName === packageName && r.version === version)) throw fail('请先安装插件');
      const profiles = await this.profiles(state);
      let configuration = { plugins: [] };
      try { configuration = (await profiles.get(botId)).configuration; } catch (error) { if (error.code !== 'PROFILE_NOT_FOUND') throw error; }
      this.bot(botId, enabled); // The Bot may have changed while validating artifacts.
      const siblings = new Set(state.receipts.filter(r => r.packageName === packageName).map(r => pluginId(packageName, r.version)));
      const plugins = configuration.plugins.filter(p => enabled ? !siblings.has(p.id) : p.id !== id);
      if (enabled) plugins.push({ id });
      const capabilityIds = configuration.capabilityIds == null ? configuration.capabilityIds :
        [...configuration.capabilityIds.filter(cap => ![...siblings].some(s => cap === s + '.tool')),
          ...(enabled ? [id + '.tool'] : [])];
      const saved = await profiles.configure({ botId, ...configuration, plugins, capabilityIds });
      // The profile is the assignment authority. An audit failure is surfaced;
      // status still reads the committed profile rather than a second mapping.
      this.save(state, { action: enabled ? 'assign' : 'unassign', packageName, version, botId, revision: saved.revision });
      return { botId, packageName, version, enabled };
    });
  }
  uninstall({ packageName, version }) {
    return this.mutate(async () => {
      reviewed(packageName, version);
      const state = this.read(), receipt = state.receipts.find(r => r.packageName === packageName && r.version === version);
      if (!receipt) return { alreadyRemoved: true };
      if ((await this.selections(state)).some(row => row.id === pluginId(packageName, version))) throw fail('请先取消所有 Bot 的分配，再卸载此版本', 'MARKET_ASSIGNED');
      await (await this.market()).verifyReceipt(receipt);
      // Commit removal first: a crash can leave unused bytes, never an installed
      // record pointing at an artifact already removed from disk.
      state.receipts = state.receipts.filter(r => r !== receipt);
      this.save(state, { action: 'uninstall', packageName, version });
      try { await fs.promises.rm(receipt.artifactDir, { recursive: true }); }
      catch (_) { return { packageName, version, warning: '插件已停用，磁盘缓存未完全清理；可重新安装后再次卸载。' }; }
      return { packageName, version };
    });
  }
  async templates() {
    const response = await this.fetch(AWESOME, { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]) });
    if (!response.ok) throw fail('Awesome Bot 暂时无法连接，请重试');
    const bytes = await response.arrayBuffer(); if (bytes.byteLength > 8 * 1024 * 1024) throw fail('模板目录过大');
    const data = JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (!Array.isArray(data.entries) || data.entries.length > 1000) throw fail('模板目录格式无效');
    const text = (s, max) => typeof s === 'string' ? s.slice(0, max) : '';
    return { source: AWESOME, entries: data.entries.map(e => ({ id: text(e.id, 120), name: text(e.name, 120), summary: text(e.summary, 500),
      persona: text(e.persona, 12000), requirements: Array.isArray(e.requirements) ? e.requirements.slice(0, 12).map(v => text(v, 300)) : [],
      version: text(e.version, 80), license: text(e.license, 80), author: text(e.author, 120) })).filter(e => e.id && e.name && e.persona) };
  }
  async runAgentTools(options = {}, engine) {
    if (this.closing || this.pending) throw fail('插件维护中，请稍后重试', 'MARKET_BUSY');
    this.active++;
    try {
      const catalog = describeAgentDriver(engine).id === 'dsh' ? await this.catalog() : [];
      const host = createDshHost({ rootDir: this.rootDir, pluginCatalog: catalog });
      const { allowAssignedMarketTools, ...execution } = options;
      if (allowAssignedMarketTools === true && Array.isArray(options.allowedTools) && options.allowedTools.length && !options.instanceId) {
        execution.allowedTools = [...new Set([...options.allowedTools, ...await this.toolsForBot(options.botId || options.context?.botId)])];
      }
      return await host.runAgentTools(execution, engine);
    } finally { this.active--; }
  }
  async toolsForBot(botId) {
    const bot = this.getBots().find(bot => bot.id === botId);
    if (!bot?.toolsEnabled || bot.agent?.id || describeAgentDriver(bot.harness || undefined).id !== 'dsh') return [];
    if (!this.read().receipts.length) return [];
    try { return (await (await this.profiles()).get(botId)).allowedTools; }
    catch (error) { if (error.code === 'PROFILE_NOT_FOUND') return []; throw error; }
  }
  async close() { this.closing = true; this.abort.abort(); await this.pending?.catch(() => {}); }
}
module.exports = { MarketService };
