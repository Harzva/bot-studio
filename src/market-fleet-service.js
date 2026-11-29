'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL, fileURLToPath } = require('node:url');
const fleet = require('./fleet');
const { validBotId } = require('./persistence');
const { normalizeMarketInstalled, MARKET_ID, MARKET_VERSION } = require('./market-installed');
const { protectRendererBotSettings } = require('./bot-settings-state');
const { primaryIdentity } = require('./primary-identity');

// The authority is part of the desktop program, never supplied by a request
// or by the catalogue that is being verified.
const OFFICIAL_KEY = 'ed25519-lwX9w-lZbYAlq3lw';
const OFFICIAL_PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtiVvrUezOTBB9UYuiZf57A+Eu4w7Wz6uLf80LUBb1UA=\n-----END PUBLIC KEY-----\n';
const PATCH_FIELDS = new Set(['persona', 'skills', 'model', 'temperature', 'avatar', 'color']);
const copy = value => JSON.parse(JSON.stringify(value));
const problem = (code, message) => Object.assign(new Error(message), { code, marketSafe: true });
function request(input, allowed) {
  const value = input === undefined ? {} : input;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw problem('MARKET_REQUEST_INVALID', '市场请求包含不支持的参数。');
  }
  return value;
}
function target(input) {
  const value = request(input, ['id', 'version']);
  if (typeof value.id !== 'string' || !MARKET_ID.test(value.id) ||
      value.version !== undefined && (typeof value.version !== 'string' || !MARKET_VERSION.test(value.version))) {
    throw problem('MARKET_REQUEST_INVALID', '请指定有效的市场条目和完整版本号。');
  }
  return value;
}
function failed(error) {
  return { ok: false, code: error?.marketSafe || error?.code === 'MARKET_RECORD_INVALID' ? error.code : 'MARKET_FAILED',
    message: error?.marketSafe || error?.code === 'MARKET_RECORD_INVALID' ? error.message : '市场操作未完成，请检查目录完整性及本机存储。' };
}
function requirePlan(plan) {
  if (!plan || plan.ok !== true) throw problem('MARKET_PLAN_FAILED',
    Array.isArray(plan?.errors) ? plan.errors.join('；').slice(0, 1600) : '无法生成可安装的市场计划。');
  return plan;
}
function normalizedRecord(record, times, updatedAt) {
  const { schema, id, kind, version, installedAt, bots, declaredPermissions } = record;
  return normalizeMarketInstalled([{ schema, id, kind, version, installedAt, bots, declaredPermissions, times, updatedAt }])[0];
}
// Portable Fleet skills historically use "s_<name>" (including Chinese).
// Desktop settings use strict ASCII IDs. Adapt only identity, retaining the
// marketplace's names, descriptions, ordering and merge decisions.
function desktopSkillIds(skills, current = []) {
  const existing = new Map(current.filter(skill => skill && validBotId(skill.id)).map(skill => [skill.id, skill.name]));
  const used = new Set();
  return skills.map(skill => {
    const local = current.find(value => value?.name === skill.name && validBotId(value.id) && !used.has(value.id));
    let id = local?.id || (validBotId(skill.id) ? skill.id : '');
    let attempt = 0;
    while (!id || used.has(id) || existing.has(id) && existing.get(id) !== skill.name) {
      id = 'market_' + createHash('sha256').update(skill.name + (attempt ? '\0' + attempt : '')).digest('hex');
      attempt++;
    }
    used.add(id);
    return { ...skill, id };
  });
}

class MarketFleetService {
  constructor({ root, home, appVersion, getState, commitState, assertAllowed = () => {}, now = Date.now }) {
    if (!path.isAbsolute(root || '') || !path.isAbsolute(home || '') ||
        typeof getState !== 'function' || typeof commitState !== 'function' || typeof assertAllowed !== 'function') {
      throw new Error('MarketFleetService requires trusted local paths and state adapters');
    }
    this.root = path.resolve(root); this.home = path.resolve(home);
    this.cacheDir = path.join(this.home, 'market-cache');
    this.appVersion = appVersion; this.getState = getState; this.commitState = commitState;
    this.assertAllowed = assertAllowed; this.now = typeof now === 'function' ? now : () => now;
    this.pending = Promise.resolve();
    this.pendingWrites = 0;
    this.closed = false;
  }
  isBusy() { return this.pendingWrites > 0; }
  async safe(fn) { try { return await fn(); } catch (error) { return failed(error); } }
  stopAdmission() { this.closed = true; }
  async close({ timeoutMs = 15000 } = {}) {
    this.stopAdmission();
    let timer;
    try { await Promise.race([this.pending, new Promise((_, reject) => { timer = setTimeout(() => reject(problem('MARKET_DRAIN_PENDING', '市场操作尚未确认结束，请稍后再次退出。')), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
  write(fn) {
    if (this.closed) return Promise.resolve(failed(problem('MARKET_CLOSED', '市场正在关闭，本次没有提交。')));
    this.pendingWrites++;
    const current = this.pending.then(() => this.safe(fn)).finally(() => { this.pendingWrites--; });
    this.pending = current.then(() => undefined, () => undefined);
    return current;
  }
  async modules() {
    const names = ['catalogue', 'trust', 'sources', 'plan', 'install', 'update', 'cache-gc', 'registry', 'semver'];
    const imported = await Promise.all(names.map(name => import(pathToFileURL(path.join(this.root, 'src', name + '.mjs')).href)));
    return Object.assign({}, ...imported);
  }
  async catalogue() {
    try {
      const modules = await this.modules();
      const pinned = await modules.resolvePinnedKeys({ explicitPath: path.join(this.root, 'keys', 'official.public.json') });
      if (Object.keys(pinned.keys).length !== 1 || pinned.keys[OFFICIAL_KEY] !== OFFICIAL_PEM) throw new Error('anchor mismatch');
      const cat = await modules.loadCatalogue([path.join(this.root, 'registry', 'index.json')], { pinned, now: this.now() });
      modules.assertRegistryTrusted(cat.registrySignature);
      if (cat.sources.some(source => !['valid', 'expiring'].includes(source.lifetime?.state))) {
        throw problem('MARKET_CATALOGUE_EXPIRED', '市场目录签名已过期、尚未生效或缺少有效期，请更新官方目录。');
      }
      for (const entry of cat.entries) {
        const gate = modules.gateEntry(entry);
        if (!gate.ok) throw new Error('untrusted entry');
        for (const version of entry.versions) {
          const url = new URL(version.url, version.sourceBase || cat.baseUrl);
          if (url.protocol !== 'file:') throw new Error('bundled market must remain local');
          const target = path.resolve(fileURLToPath(url));
          if (!target.startsWith(this.root + path.sep)) throw new Error('content outside bundled market');
          const real = fs.realpathSync(target), realRoot = fs.realpathSync(this.root);
          if (!real.startsWith(realRoot + path.sep)) throw new Error('content link outside bundled market');
        }
      }
      // Deliberately no cache: each local manifest must be checked again, and
      // plan cannot fetch a network URL or cause a cache write.
      const loadManifest = modules.createLoader({ ...cat, requireSignature: true,
        fetchImpl: async () => { throw new Error('network is disabled for the bundled market'); } });
      return { modules, cat, loadManifest };
    } catch (error) {
      if (error.marketSafe) throw error;
      throw problem('MARKET_TRUST_INVALID', '市场目录或内容校验失败，请检查官方公钥、签名和文件完整性。');
    }
  }
  snapshot() {
    const state = this.getState();
    if (!state || !Array.isArray(state.bots)) throw problem('MARKET_STATE_INVALID', '当前机器人状态无法读取。');
    const fingerprint = JSON.stringify(state);
    const snapshot = copy(state);
    snapshot.marketInstalled = normalizeMarketInstalled(snapshot.marketInstalled);
    return { state: snapshot, fingerprint };
  }
  allowed() {
    if (this.closed) throw problem('MARKET_CLOSED', '市场正在关闭，本次没有提交。');
    let outcome;
    try { outcome = this.assertAllowed(); }
    catch (error) {
      throw problem(error?.code === 'MARKET_BUSY' ? error.code : 'MARKET_BUSY',
        error?.code === 'MARKET_BUSY' ? error.message : '请先结束正在执行的任务，再维护市场安装。');
    }
    if (outcome && typeof outcome.then === 'function') throw problem('MARKET_HOST_INVALID', '市场写入检查必须同步完成。');
    if (outcome === false || outcome?.ok === false) throw problem(outcome?.code || 'MARKET_BUSY', outcome?.message || '请先结束正在执行的任务，再维护市场安装。');
  }
  commit(next, before) {
    this.allowed();
    if (JSON.stringify(this.getState()) !== before.fingerprint) throw problem('MARKET_STATE_CHANGED', '机器人状态已变化，请重新操作；本次没有安装或更新。');
    // The generic import host normalizes a missing primary to its first Bot.
    // A market install must never acquire that management/container/screen
    // authority merely by supplying the first Bot in an uninitialized state.
    if (primaryIdentity(before.state).primaryStatus !== 'ready') {
      throw problem('MARKET_INITIALIZATION_REQUIRED', '请先在主窗口完成初始化并明确选择主 Bot，再安装或更新市场模板。');
    }
    const revision = before.state.ownerSettingsRevision || 0;
    if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) throw problem('MARKET_STATE_INVALID', '机器人状态版本无效。');
    // Share the same revision rules as explicit UI edits. Agent settings CAS
    // must also reject a snapshot taken before this template content update.
    const unchanged = new Map(next.bots.filter(bot => {
      const old = before.state.bots.find(value => value.id === bot.id);
      return old && JSON.stringify(old) === JSON.stringify(bot);
    }).map(bot => [bot.id, bot]));
    next = protectRendererBotSettings(next, before.state).state;
    next.bots = next.bots.map(bot => unchanged.get(bot.id) || bot);
    next.ownerSettingsRevision = revision + 1;
    next.marketInstalled = normalizeMarketInstalled(next.marketInstalled);
    const result = this.commitState(next);
    if (result && typeof result.then === 'function') throw problem('MARKET_HOST_INVALID', '市场状态提交必须同步完成。');
    if (result?.ok !== true) throw problem('MARKET_COMMIT_FAILED', result?.message || '安装没有保存，请检查本机存储后重试。');
    return result;
  }
  ensureMembers(record, state) {
    if (record.bots.some(member => !state.bots.some(bot => bot.id === member.botId))) {
      throw problem('MARKET_BOT_MISSING', '安装记录中的机器人已不存在；本次没有更新，不会猜测或替换其他机器人。');
    }
  }
  async build(ctx, input) {
    return requirePlan(await ctx.modules.buildPlan({ id: input.id, forceVersion: input.version,
      entries: ctx.cat.entries, loadManifest: ctx.loadManifest, baseUrl: ctx.cat.baseUrl, openbotVersion: this.appVersion }));
  }
  list(input) {
    return this.safe(async () => {
      const options = request(input, ['query', 'kind']);
      if (options.query !== undefined && (typeof options.query !== 'string' || options.query.length > 200) ||
          options.kind !== undefined && !['template', 'bundle', 'connector'].includes(options.kind)) {
        throw problem('MARKET_REQUEST_INVALID', '市场筛选条件无效。');
      }
      const { cat } = await this.catalogue();
      const query = (options.query || '').trim().toLowerCase();
      const entries = cat.entries.filter(entry => (!options.kind || entry.kind === options.kind) &&
        (!query || [entry.id, entry.name, entry.summary, ...(entry.tags || [])].join(' ').toLowerCase().includes(query)))
        .map(entry => ({ id: entry.id, kind: entry.kind, name: entry.name, summary: entry.summary,
          versions: entry.versions.map(version => ({ version: version.version, revoked: version.revoked === true })) }));
      return { ok: true, entries, installed: normalizeMarketInstalled(this.getState()?.marketInstalled) };
    });
  }
  plan(input) {
    return this.safe(async () => {
      const selection = target(input), ctx = await this.catalogue();
      return await this.build(ctx, selection);
    });
  }
  install(input) {
    return this.write(async () => {
      const selection = target(input); this.allowed();
      const before = this.snapshot(), ctx = await this.catalogue();
      const plan = await this.build(ctx, selection);
      const old = before.state.marketInstalled.find(record => record.id === selection.id);
      if (old) {
        this.ensureMembers(old, before.state);
        if (old.version !== plan.rootVersion) {
          const direction = ctx.modules.compare(plan.rootVersion, old.version) < 0 ? 'rollback' : 'upgrade';
          return this.change(ctx, { ...selection, version: plan.rootVersion }, direction, before, true);
        }
        const record = normalizedRecord(old, old.times + 1, new Date(this.now()).toISOString());
        const next = copy(before.state);
        next.marketInstalled = next.marketInstalled.map(item => item.id === record.id ? record : item);
        this.commit(next, before);
        return { ok: true, alreadyInstalled: true, version: record.version, record, botIds: record.bots.map(bot => bot.botId), report: { added: [] } };
      }
      const built = ctx.modules.materialize(plan, { now: this.now(), existing: before.state.bots });
      if (!built.ok) throw problem('MARKET_INSTALL_FAILED', built.message);
      const imported = this.importNew(built.bundle, before.state);
      const record = normalizedRecord({ ...built.record, bots: built.record.bots.map(bot => ({
        ...bot, botId: imported.ids.get(bot.botId)
      })) }, 1, new Date(this.now()).toISOString());
      imported.state.marketInstalled = [...before.state.marketInstalled, record];
      this.commit(imported.state, before);
      return { ok: true, version: record.version, record, botIds: record.bots.map(bot => bot.botId), report: { ...built.report, import: imported.report } };
    });
  }
  importNew(bundle, state) {
    if (bundle.bots.some(bot => bot.toolsEnabled !== false || bot.containerEnabled !== false)) throw problem('MARKET_PERMISSION_INVALID', '市场安装不能授予工具或容器权限。');
    const imported = fleet.importBundle(bundle, state, { strategy: 'merge' });
    if (!imported.ok) throw problem('MARKET_IMPORT_FAILED', '市场配置包无法导入，原机器人保持不变。');
    const ids = new Map(), existing = new Set(state.bots.map(bot => bot.id));
    for (const source of bundle.bots) {
      const id = imported.report.renamed.find(row => row.from === source.id)?.to || source.id;
      const bot = imported.state.bots.find(bot => bot.id === id);
      if (!bot || existing.has(id) || [...ids.values()].includes(id) || bot.toolsEnabled === true || bot.containerEnabled === true) {
        throw problem('MARKET_IMPORT_FAILED', '导入后的机器人身份或权限不匹配，未保存。');
      }
      // Fleet intentionally omits grants from portable config. Make their
      // absence explicit on the newly created instance, never on an old Bot.
      bot.toolsEnabled = false;
      bot.containerEnabled = false;
      bot.skills = desktopSkillIds(bot.skills || []);
      ids.set(source.id, id);
    }
    if (imported.state.bots.length !== state.bots.length + bundle.bots.length) throw problem('MARKET_IMPORT_FAILED', '导入数量与市场计划不一致，未保存。');
    return { ...imported, ids };
  }
  upgrade(input) { return this.update(input, 'upgrade'); }
  rollback(input) { return this.update(input, 'rollback'); }
  update(input, direction) {
    return this.write(async () => {
      const selection = target(input); this.allowed();
      const before = this.snapshot(), ctx = await this.catalogue();
      return this.change(ctx, selection, direction, before, false);
    });
  }
  async change(ctx, selection, direction, before, countInstall) {
    const old = before.state.marketInstalled.find(record => record.id === selection.id);
    if (!old) throw problem('MARKET_NOT_INSTALLED', '此条目尚未安装。');
    this.ensureMembers(old, before.state);
    const plan = requirePlan(await ctx.modules[direction === 'rollback' ? 'planRollback' : 'planUpgrade']({
      installed: old, entries: ctx.cat.entries, loadManifest: ctx.loadManifest, currentBots: before.state.bots,
      openbotVersion: this.appVersion, version: selection.version, now: new Date(this.now()).toISOString()
    }));
    if (plan.upToDate || plan.noop) return { ok: true, noop: true, version: old.version, record: old, botIds: old.bots.map(bot => bot.botId), report: { noop: true } };
    const applied = ctx.modules.applyUpgrade(plan, plan.installPlan, { installed: old, existing: before.state.bots, now: this.now() });
    if (!applied.ok || !applied.patch || !applied.record || applied.report.skippedMissing?.length) {
      throw problem('MARKET_UPDATE_FAILED', applied.message || '更新计划无法安全应用。');
    }
    let next = copy(before.state);
    for (const update of applied.patch.updates) {
      if (!old.bots.some(member => member.botId === update.botId) ||
          Object.keys(update.patch).some(key => !PATCH_FIELDS.has(key))) throw problem('MARKET_PATCH_INVALID', '市场更新包含不允许修改的字段或机器人。');
      const bot = next.bots.find(bot => bot.id === update.botId);
      if (!bot) throw problem('MARKET_BOT_MISSING', '更新目标已不存在。');
      const patch = copy(update.patch);
      if (Object.hasOwn(patch, 'skills')) patch.skills = desktopSkillIds(patch.skills, bot.skills || []);
      Object.assign(bot, patch);
    }
    const additions = applied.patch.additions || [];
    let ids = new Map();
    if (additions.length) {
      const imported = this.importNew({ schema: 'openbot.fleet/1', app: 'Bot Studio', appVersion: this.appVersion,
        exportedAt: this.now(), device: 'market', mode: 'config', bots: additions, shared: { skills: [], files: [] } }, next);
      next = imported.state; ids = imported.ids;
    }
    const record = normalizedRecord({ ...applied.record, bots: applied.record.bots.map(bot => ({
      ...bot, botId: ids.get(bot.botId) || bot.botId
    })) }, old.times + (countInstall ? 1 : 0), new Date(this.now()).toISOString());
    this.ensureMembers(record, next);
    next.marketInstalled = next.marketInstalled.map(item => item.id === record.id ? record : item);
    this.commit(next, before);
    return { ok: true, version: record.version, record, botIds: record.bots.map(bot => bot.botId), report: applied.report };
  }
  assertCachePath() {
    for (const directory of [this.home, this.cacheDir, path.join(this.cacheDir, 'content')]) {
      if (!fs.existsSync(directory)) continue;
      if (fs.lstatSync(directory).isSymbolicLink() || !fs.statSync(directory).isDirectory()) throw problem('MARKET_CACHE_INVALID', '市场缓存路径无效，未执行清理。');
    }
    for (const directory of [this.cacheDir, path.join(this.cacheDir, 'content')]) {
      if (!fs.existsSync(directory)) continue;
      for (const name of fs.readdirSync(directory)) if (name.endsWith('.json') && fs.lstatSync(path.join(directory, name)).isSymbolicLink()) {
        throw problem('MARKET_CACHE_INVALID', '市场缓存含符号链接，未执行清理。');
      }
    }
  }
  cacheGc(input) {
    return this.write(async () => {
      const options = request(input, ['dryRun', 'limitBytes']);
      if (options.dryRun !== undefined && typeof options.dryRun !== 'boolean' ||
          options.limitBytes !== undefined && (!Number.isSafeInteger(options.limitBytes) || options.limitBytes < 0)) throw problem('MARKET_REQUEST_INVALID', '缓存清理参数无效。');
      const before = this.snapshot(), { modules } = await this.catalogue();
      const keep = new Set();
      for (const record of before.state.marketInstalled) {
        keep.add(record.id + '@' + record.version);
        record.bots.forEach(bot => keep.add(bot.templateId + '@' + bot.templateVersion));
      }
      this.assertCachePath();
      if (options.dryRun === false) {
        this.allowed();
        if (JSON.stringify(this.getState()) !== before.fingerprint) throw problem('MARKET_STATE_CHANGED', '安装状态已变化，请重新预演缓存清理。');
      }
      return { ok: true, ...await modules.gcCache({ dir: this.cacheDir, keep,
        dryRun: options.dryRun !== false, ...(options.limitBytes === undefined ? {} : { limitBytes: options.limitBytes }) }) };
    });
  }
}

module.exports = { MarketFleetService };
