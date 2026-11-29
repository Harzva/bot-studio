'use strict';

// 市场源与 Bot 模板安装。复用 vendor/awesome-bot-engine 里固定的
// openbot.market.registry/1 引擎（schema 校验、内容摘要、版本规划、materialize），
// 不在本仓库再造第二套解析或安装逻辑。
//
// 添加市场 = 添加一份可校验的目录索引（HTTPS JSON），不是下载远程 JS/HTML 注入
// renderer。模板安装 = 引擎 plan → materialize 成 openbot.fleet/1 → 走宿主受控
// 导入 → 记录实际返回的 Bot ID。收据是「市场条目 ↔ 实际 Bot」的唯一关联，
// 重复点击与崩溃恢复都依赖它防重复创建；没有真实 ID 对账前不开放自动更新/回滚。

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const marketInstallQueues = new Map();
const { pathToFileURL } = require('node:url');
const { writeJson, validBotId } = require('./persistence');
const { GrokBotSyncService } = require('./grokbot-sync-service');

const DEFAULT_SOURCES = [
  { id: 'awesome-bot', url: 'https://harzva.github.io/awesome-bot/registry/index.json', label: 'Awesome Bot', builtin: true, enabled: true }
];
const SOURCES_SCHEMA = 1;
const RECEIPTS_SCHEMA = 1;
const MAX_SOURCES = 12;
const MAX_INSTALLS = 100;
const fail = (message, code = 'MARKET_SOURCE_INVALID') => Object.assign(new Error(message), { code });
const copy = value => JSON.parse(JSON.stringify(value));
const httpsUrl = value => {
  if (typeof value !== 'string') return null;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.href === value ? url : null; }
  catch (_) { return null; }
};

async function loadEngine(engineRoot) {
  const mod = name => import(pathToFileURL(path.join(engineRoot, 'src', name + '.mjs')).href);
  const [registry, sources, plan, install, manifest] = await Promise.all(
    [mod('registry'), mod('sources'), mod('plan'), mod('install'), mod('manifest')]);
  return { registry, sources, plan, install, manifest };
}

class MarketSourceService {
  constructor({ dir, engineRoot, getBots = () => [], appVersion = '0.0.0', importBundle, getSupervisionPermission = () => null, fetchImpl, now = () => new Date().toISOString(), grokBotApply, grokBotIntervalMs, grokBotToken, grokBotOnChange, autoStartGrokBotSync = true }) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(dir).root) throw fail('市场源需要独立数据目录');
    this.dir = path.resolve(dir);
    this.file = path.join(this.dir, 'market', 'sources.json');
    this.receiptFile = path.join(this.dir, 'market', 'installed-templates.json');
    this.transactionFile = path.join(this.dir, 'market', 'install-transactions.json');
    this.engineRoot = path.resolve(engineRoot);
    this.getBots = getBots;
    this.getSupervisionPermission=getSupervisionPermission;
    this.appVersion = String(appVersion);
    this.importBundle = importBundle; // 宿主受控导入：fleet 包 → 实际落库，返回 {ok, report}
    this.fetchImpl = fetchImpl || null; // 缺省用引擎内置 fetch（仅 https、限时限速）
    this.now = now;
    this.closed = false;
    this.engine = null;
    this.registries = new Map(); // sourceId -> { at, registry, baseUrl, error }
    this.grokBotSync = new GrokBotSyncService({ dir: this.dir, fetchImpl: fetchImpl || globalThis.fetch, now, getBots, intervalMs: grokBotIntervalMs, token: grokBotToken, onChange: grokBotOnChange, applyBundle: grokBotApply });
    if (autoStartGrokBotSync) this.grokBotSync.start();
  }

  async eng() { if (!this.engine) this.engine = await loadEngine(this.engineRoot); return this.engine; }

  read() {
    for (const target of [this.dir, path.dirname(this.file), this.file, this.receiptFile, this.transactionFile]) {
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw fail('市场资料路径无效');
    }
    if (!fs.existsSync(this.file)) return { schema: SOURCES_SCHEMA, sources: copy(DEFAULT_SOURCES), audit: [] };
    if (fs.statSync(this.file).size > 256 * 1024) throw fail('市场源记录过大');
    let state;
    try { state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { throw fail('市场源记录无法读取，请恢复备份'); }
    if (state.schema !== SOURCES_SCHEMA || !Array.isArray(state.sources) || !Array.isArray(state.audit) || state.audit.length > 200) throw fail('市场源记录无效');
    const seen = new Set();
    for (const source of state.sources) {
      if (!source || typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(source.id) || seen.has(source.id)) throw fail('市场源记录无效');
      seen.add(source.id);
      if (!httpsUrl(source.url) || typeof source.label !== 'string' || !source.label.trim() || source.label.length > 60) throw fail('市场源记录无效');
      if (source.enabled !== false && source.enabled !== true) throw fail('市场源记录无效');
    }
    if (!seen.has(DEFAULT_SOURCES[0].id)) throw fail('默认市场源记录缺失');
    return state;
  }

  save(state, event) {
    this.read(); // 文件被替换时拒绝继续，不静默恢复空白。
    state.audit = [...state.audit, { at: this.now(), actor: 'desktop-user', ...event }].slice(-200);
    writeJson(this.file, state);
  }

  sources() { return copy(this.read().sources); }

  status() {
    return this.read().sources.map(source => {
      const cached = this.registries.get(source.id);
      return { ...source, status: source.enabled === false ? { state: 'disabled' }
        : cached ? (cached.error ? { state: 'error', error: cached.error, at: cached.at }
          : { state: 'ok', entries: cached.registry.entries.length, updatedAt: cached.registry.updatedAt || null, at: cached.at })
        : { state: 'unread' } };
    });
  }

  add({ url, label }) {
    const parsed = httpsUrl(url);
    if (!parsed) throw fail('请提供有效的 HTTPS 市场索引地址');
    if (parsed.search || parsed.hash) throw fail('市场索引地址不带查询或片段');
    const name = typeof label === 'string' && label.trim() ? label.trim().slice(0, 60) : parsed.hostname;
    const state = this.read();
    if (state.sources.length >= MAX_SOURCES) throw fail(`最多保留 ${MAX_SOURCES} 个市场源`);
    if (state.sources.some(s => s.url === parsed.href)) throw fail('这个市场索引已存在');
    return { state, source: { id: 'src-' + Math.random().toString(36).slice(2, 8), url: parsed.href, label: name, builtin: false, enabled: true } };
  }

  async addAndVerify(request) {
    const { state, source } = this.add(request);
    const registry = await this.fetchRegistry(source, { fresh: true });
    if (registry.error) throw fail(`无法读取该市场索引：${registry.error}`, 'MARKET_SOURCE_UNREACHABLE');
    state.sources.push(source);
    this.save(state, { action: 'add-source', id: source.id, url: source.url, label: source.label, entries: registry.registry.entries.length });
    return this.status();
  }

  remove(id) {
    if (marketInstallQueues.has(this.dir)) throw fail('模板正在安装，请等待完成后重试', 'MARKET_INSTALL_BUSY');
    const state = this.read();
    const source = state.sources.find(s => s.id === id);
    if (!source) return this.status();
    if (source.builtin) throw fail('默认市场源不能移除，只能停用');
    if (this.marketTransactions().transactions.some(tx => tx.receipt.sourceId === id)) throw this.marketReconcileError();
    const receipts = this.receipts().installs.filter(r => r.sourceId === id);
    if (receipts.length) throw fail('先卸载来自该市场的已安装模板，再移除市场源', 'MARKET_SOURCE_IN_USE');
    state.sources = state.sources.filter(s => s.id !== id);
    this.registries.delete(id);
    this.save(state, { action: 'remove-source', id });
    return this.status();
  }

  setEnabled(id, enabled) {
    if (typeof enabled !== 'boolean') throw fail('请明确启用或停用');
    const state = this.read();
    const source = state.sources.find(s => s.id === id);
    if (!source) throw fail('找不到这个市场源');
    source.enabled = enabled;
    this.save(state, { action: enabled ? 'enable-source' : 'disable-source', id });
    return this.status();
  }

  async refresh(id) {
    const state = this.read();
    const source = state.sources.find(s => s.id === id);
    if (!source) throw fail('找不到这个市场源');
    const registry = await this.fetchRegistry(source, { fresh: true });
    this.save(state, { action: 'refresh-source', id, ok: !registry.error, error: registry.error || '' });
    return this.status();
  }

  /** 读取并校验一份目录（引擎 validateRegistry + 签名/有效期检查），带 60 秒缓存。 */
  async fetchRegistry(source, { fresh = false } = {}) {
    const cached = this.registries.get(source.id);
    if (!fresh && source.enabled !== false && cached && !cached.error && Date.now() - cached.at < 60000) return cached;
    const { registry, sources: sourcesMod } = await this.eng();
    const load = await sourcesMod.fetchJson(source.url, this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
    if (!load.ok) {
      const entry = { at: Date.now(), registry: null, baseUrl: source.url, error: load.error || '读取失败' };
      if (source.enabled !== false) this.registries.set(source.id, entry);
      return entry;
    }
    const checked = registry.validateRegistry(load.value);
    if (!checked.ok) {
      const entry = { at: Date.now(), registry: null, baseUrl: source.url, error: '目录格式无效：' + checked.errors[0] };
      if (source.enabled !== false) this.registries.set(source.id, entry);
      return entry;
    }
    const entry = { at: Date.now(), registry: checked.value, baseUrl: load.url || source.url, error: null };
    if (source.enabled !== false) this.registries.set(source.id, entry);
    return entry;
  }

  /** 合并所有启用源的目录条目；来源与 verified 状态始终保留，不归并成一个无来源列表。 */
  async catalog() {
    const state = this.read();
    const entries = []; const failures = [];
    for (const source of state.sources.filter(s => s.enabled !== false)) {
      const loaded = await this.fetchRegistry(source);
      if (loaded.error) { failures.push({ id: source.id, label: source.label, error: loaded.error }); continue; }
      for (const entry of loaded.registry.entries) {
        entries.push({ id: entry.id, name: entry.name, summary: entry.summary, tags: entry.tags || [],
          verified: entry.verified === true, publisher: entry.publisher && entry.publisher.name || '',
          versions: (entry.versions || []).map(v => ({ version: v.version, integrity: v.integrity })),
          sourceId: source.id, sourceLabel: source.label });
      }
    }
    return { entries, failures, sources: this.status() };
  }

  receipts() {
    this.read();
    if (!fs.existsSync(this.receiptFile)) return { schema: RECEIPTS_SCHEMA, installs: [], audit: [] };
    if (fs.statSync(this.receiptFile).size > 1024 * 1024) throw fail('模板安装记录过大');
    let state;
    try { state = JSON.parse(fs.readFileSync(this.receiptFile, 'utf8')); } catch (_) { throw fail('模板安装记录无法读取，请恢复备份'); }
    if (state.schema !== RECEIPTS_SCHEMA || !Array.isArray(state.installs) || state.installs.length > MAX_INSTALLS || !Array.isArray(state.audit) || state.audit.length > 200) throw fail('模板安装记录无效');
    const seen = new Set();
    for (const receipt of state.installs) {
      if (!receipt || typeof receipt.entryId !== 'string' || typeof receipt.sourceId !== 'string' || typeof receipt.botId !== 'string' ||
          !validBotId(receipt.botId) || seen.has(receipt.sourceId + '/' + receipt.entryId)) throw fail('模板安装记录无效');
      seen.add(receipt.sourceId + '/' + receipt.entryId);
    }
    return state;
  }

  saveReceipts(state, event) {
    this.receipts(); // Fail closed on replaced files.
    state.audit = [...state.audit, { at: this.now(), actor: 'desktop-user', ...event }].slice(-200);
    this.marketWrite(this.receiptFile, state);
  }

  /** 安装状态：安装收据 + Bot 实际存在情况 + 配置完整度（模型/执行者是否可选）。 */
  installStatus() {
    if (!marketInstallQueues.has(this.dir)) this.marketRecover();
    const bots = this.getBots();
    return this.receipts().installs.map(receipt => {
      const bot = bots.find(b => b.id === receipt.botId) || null;
      return { ...copy(receipt), supervisionPermission: this.getSupervisionPermission(receipt.botId), botAlive: !!bot, bot: bot ? { id: bot.id, name: bot.name, model: bot.model || '', toolsEnabled: bot.toolsEnabled === true, agent: bot.agent || null } : null };
    });
  }

  async entryManifest({ entryId, version }) {
    if (typeof entryId !== 'string' || !entryId) throw fail('缺少模板 ID');
    const state = this.read();
    const holders = state.sources.filter(s => s.enabled !== false);
    const { sources: sourcesMod, manifest: manifestMod } = await this.eng();
    for (const holder of holders) {
      const loaded = await this.fetchRegistry(holder);
      if (loaded.error) continue;
      const entry = loaded.registry.entries.find(e => e.id === entryId);
      if (!entry) continue;
      const pinned = (entry.versions || []).find(v => v.version === version) || (entry.versions || [])[0];
      if (!pinned) continue;
      // 展示层读原始文档（x-requires 等扩展字段会被 validate 归一化剥掉），
      // 校验链与引擎 loader 一致：同一地址 → canonical 摘要比对 → validateManifest。
      // 安装路径仍走引擎 loader，由它独立校验后才 materialize。
      let url;
      try { url = new URL(pinned.url, loaded.baseUrl).toString(); } catch (_) { continue; }
      const raw = await sourcesMod.fetchJson(url, this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
      if (!raw.ok) throw fail('模板内容读取失败：' + raw.error, 'MARKET_TEMPLATE_INVALID');
      if (await manifestMod.integrityOf(raw.value) !== pinned.integrity) {
        throw fail('模板内容与目录登记的摘要不一致，已拒绝读取', 'MARKET_TEMPLATE_INVALID');
      }
      const checked = manifestMod.validateManifest(raw.value, entryId);
      if (!checked.ok) throw fail('模板格式无效：' + checked.errors.join('; '), 'MARKET_TEMPLATE_INVALID');
      return { manifest: raw.value, source: { id: holder.id, label: holder.label, url: holder.url }, integrity: pinned.integrity, version: pinned.version };
    }
    if (!holders.length) throw fail('没有启用的市场源');
    throw fail('在启用的市场源里找不到这个模板', 'MARKET_TEMPLATE_NOT_FOUND');
  }

  async planTemplate({ entryId, version }) {
    const { manifest, source, integrity, version: resolved } = await this.entryManifest({ entryId, version });
    const { sources: sourcesMod, plan: planMod } = await this.eng();
    const loaded = await this.fetchRegistry(source);
    const loadManifest = sourcesMod.createLoader({ entries: loaded.registry.entries, baseUrl: loaded.baseUrl, keys: loaded.registry.keys || {}, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) });
    const plan = await planMod.buildPlan({ id: entryId, entries: loaded.registry.entries, loadManifest, openbotVersion: this.appVersion });
    if (!plan.ok) return { ok: false, errors: plan.errors || ['模板规划失败'], source, manifest };
    // plan.bots: {templateId, templateVersion, role, instanceName, name, avatar, color, persona, skills}
    const bots = (plan.bots || []).map(bot => ({ templateId: bot.templateId, name: bot.instanceName || bot.name, avatar: bot.avatar || '', color: bot.color || '' }));
    return { ok: true, entryId, version: resolved, source, integrity, openbot: manifest.openbot || '',
      needs: { tools: manifest.permissions && manifest.permissions.tools === true, screen: manifest.permissions && manifest.permissions.screen === true },
      requirements: manifest['x-requires'] || [], guidance: plan.guidance || manifest.guidance || null,
      bots, warnings: plan.warnings || [], _plan: plan };
  }

  // One queue per data directory, including separate service objects in this host.
  installTemplate(request) {
    if (this.closed) return Promise.reject(fail('市场服务正在关闭，未启动新的模板导入', 'MARKET_SOURCE_CLOSED'));
    const prior = marketInstallQueues.get(this.dir) || Promise.resolve();
    const run = prior.catch(() => {}).then(() => this.installSerial(request));
    marketInstallQueues.set(this.dir, run);
    return run.finally(() => { if (marketInstallQueues.get(this.dir) === run) marketInstallQueues.delete(this.dir); });
  }

  marketReconcileError() {
    return fail('模板导入结果尚未核实，请保留现有 BOT 与市场记录并联系人工核查；为避免重复创建，已停止自动安装。', 'MARKET_INSTALL_NEEDS_RECONCILE');
  }

  marketTransactions() {
    this.read();
    if (!fs.existsSync(this.transactionFile)) return { schema: 1, transactions: [] };
    if (fs.statSync(this.transactionFile).size > 1024 * 1024) throw this.marketReconcileError();
    let state;
    try { state = JSON.parse(fs.readFileSync(this.transactionFile, 'utf8')); } catch (_) { throw this.marketReconcileError(); }
    if (state.schema !== 1 || !Array.isArray(state.transactions) || state.transactions.length > MAX_INSTALLS) throw this.marketReconcileError();
    const seen = new Set();
    for (const tx of state.transactions) {
      if (!tx || typeof tx.id !== 'string' || !tx.receipt || typeof tx.receipt.entryId !== 'string' ||
          typeof tx.receipt.sourceId !== 'string' || !['importing', 'confirmed'].includes(tx.status) ||
          seen.has(tx.receipt.entryId) || !Array.isArray(tx.imports) || !tx.imports.length ||
          tx.imports.some(b => !b || !validBotId(b.id)) ||
          (tx.status === 'confirmed' && (!Array.isArray(tx.rows) || tx.rows.length !== tx.imports.length || tx.rows.some(b => !b || !validBotId(b.botId))))) throw this.marketReconcileError();
      seen.add(tx.receipt.entryId);
    }
    return state;
  }

  marketWrite(file, state) {
    try { writeJson(file, state); }
    catch (error) {
      // writeJson can fail after rename (e.g. chmod). Only exact readback proves commit.
      try { if (!fs.lstatSync(file).isSymbolicLink() && JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) === JSON.stringify(state)) return; } catch (_) {}
      throw error;
    }
  }

  marketRecover() {
    const journal = this.marketTransactions();
    for (const tx of [...journal.transactions]) {
      let receipts = this.receipts();
      if (!receipts.installs.some(r => r.installId === tx.id)) {
        if (tx.status !== 'confirmed') throw this.marketReconcileError();
        // This mapping was durably recorded from the successful host report. Never infer by name/count.
        if (tx.rows.some(row => !this.getBots().some(b => b.id === row.botId))) throw this.marketReconcileError();
        const receipt = { ...tx.receipt, installId: tx.id, bots: tx.rows, botId: tx.rows[0].botId, botName: tx.rows[0].botName };
        receipts.installs = receipts.installs.filter(r => r.entryId !== receipt.entryId);
        if (receipts.installs.length >= MAX_INSTALLS) throw this.marketReconcileError();
        receipts.installs.push(receipt);
        try { this.saveReceipts(receipts, { action: 'install-template', entryId: receipt.entryId, installId: tx.id, botId: receipt.botId }); }
        catch (_) { throw this.marketReconcileError(); }
      }
      journal.transactions = journal.transactions.filter(t => t.id !== tx.id);
      try { this.marketWrite(this.transactionFile, journal); } catch (_) { throw this.marketReconcileError(); }
    }
  }

  /** Persist intent before crossing the host import boundary; ambiguity never replays it. */
  marketAssertInstallOpen() {
    if (this.closed) throw fail('市场服务正在关闭，未启动新的模板导入', 'MARKET_SOURCE_CLOSED');
  }

  async installSerial({ entryId, version }) {
    this.marketAssertInstallOpen();
    this.marketRecover();
    const existingReceipt = this.receipts().installs.find(r => r.entryId === entryId);
    if (existingReceipt) {
      const rows = existingReceipt.bots || [{ botId: existingReceipt.botId }];
      const alive = rows.filter(r => this.getBots().some(b => b.id === r.botId));
      if (alive.length && alive.length !== rows.length) throw this.marketReconcileError();
      if (alive.length) return { ok: true, alreadyInstalled: true, botId: existingReceipt.botId, botName: existingReceipt.botName, receipt: copy(existingReceipt) };
    }
    const plan = await this.planTemplate({ entryId, version });
    this.marketAssertInstallOpen();
    if (!plan.ok) return plan;
    const { install: installMod } = await this.eng();
    this.marketAssertInstallOpen();
    const beforeIds = new Set(this.getBots().map(b => b.id));
    const materialized = installMod.materialize(plan._plan, { existing: this.getBots().map(b => ({ id: b.id, name: b.name })) });
    if (!materialized.ok) throw fail(materialized.message || '无法生成安装包');
    const journal = this.marketTransactions();
    if (journal.transactions.length || this.receipts().installs.filter(r => r.entryId !== entryId).length >= MAX_INSTALLS) throw this.marketReconcileError();
    const tx = { id: randomUUID(), status: 'importing', imports: materialized.bundle.bots.map(b => ({ id: b.id, name: b.name })),
      receipt: { sourceId: plan.source.id, sourceUrl: plan.source.url, entryId, version: plan.version, integrity: plan.integrity,
        installedAt: this.now(), permissionsWithheld: true, requirements: plan.requirements || [] } };
    this.marketAssertInstallOpen();
    journal.transactions.push(tx);
    this.marketWrite(this.transactionFile, journal); // Failure here never calls importBundle.
    try {
      this.marketAssertInstallOpen();
      // Once import is invoked, finish its confirmed mapping/receipt even after close.
      const result = await this.importBundle(materialized.bundle);
      if (!result || !result.ok) throw this.marketReconcileError();
      const renamed = result.report && result.report.renamed;
      if (!Array.isArray(renamed)) throw this.marketReconcileError();
      const renames = new Map();
      for (const row of renamed) {
        if (!row || !tx.imports.some(b => b.id === row.from) || !validBotId(row.to) || renames.has(row.from)) throw this.marketReconcileError();
        renames.set(row.from, row.to);
      }
      const used = new Set();
      tx.rows = tx.imports.map(bot => {
        // The unrenamed ID is the persisted materialized import ID, not a template ID guess.
        const actualId = renames.get(bot.id) || bot.id;
        if (!validBotId(actualId) || beforeIds.has(actualId) || used.has(actualId) || !this.getBots().some(b => b.id === actualId)) throw this.marketReconcileError();
        used.add(actualId);
        return { botId: actualId, botName: bot.name };
      });
      tx.status = 'confirmed';
      this.marketWrite(this.transactionFile, journal); // Durable mapping precedes receipt creation.
      this.marketRecover();
      const receipt = this.receipts().installs.find(r => r.installId === tx.id);
      return { ok: true, ...receipt, guidance: plan.guidance, requirements: plan.requirements, warnings: plan.warnings };
    } catch (_) { throw this.marketReconcileError(); }
  }

  /** 卸载 = 删除收据（保留 Bot 与用户数据）；Bot 删除后收据标记失联并允许重装。 */
  uninstall({ entryId }) {
    if (marketInstallQueues.has(this.dir)) throw fail('模板正在安装，请等待完成后重试', 'MARKET_INSTALL_BUSY');
    this.marketRecover();
    const state = this.receipts();
    const receipt = state.installs.find(r => r.entryId === entryId);
    if (!receipt) return { ok: true, alreadyRemoved: true };
    state.installs = state.installs.filter(r => r !== receipt);
    this.saveReceipts(state, { action: 'uninstall-template', entryId, botId: receipt.botId });
    return { ok: true, botId: receipt.botId, note: '已移除安装关联；BOT 本体、聊天与记忆保留，可在机器人列表删除。' };
  }

  close() { this.closed = true; this.registries.clear(); this.grokBotSync?.close(); }
}

module.exports = { MarketSourceService, DEFAULT_SOURCES };
