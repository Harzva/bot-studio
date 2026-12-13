'use strict';

// Read-only GitHub source polling for GrokBot/OpenBot fleet configuration.
// A repository change is durable as a pending review. No remote content is
// applied until confirmChange is called explicitly by the host.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { writeJson } = require('./persistence');
const { validateBundle, exportBot } = require('./fleet');
const { inspectManifest } = require('./fleet-hygiene');

const SCHEMA = 1;
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const MAX_SOURCES = 20;
const MAX_AUDIT = 200;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const RELATIVE_FILE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,180}$/;

const clone = value => JSON.parse(JSON.stringify(value));
const fail = (message, code = 'GROKBOT_SYNC_INVALID') => Object.assign(new Error(message), { code });
const text = (value, max = 200) => typeof value === 'string' ? value.slice(0, max) : '';

function parseGithubUrl(value) {
  if (typeof value !== 'string') throw fail('GrokBot 源需要 GitHub HTTPS 地址');
  let url;
  try { url = new URL(value); } catch (_) { throw fail('GrokBot 源需要 GitHub HTTPS 地址'); }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.search || url.hash) {
    throw fail('GrokBot 源必须是 github.com 的 HTTPS 仓库地址');
  }
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2 || !/^[A-Za-z0-9_.-]{1,100}$/.test(parts[0]) || !/^[A-Za-z0-9_.-]{1,100}(?:\.git)?$/.test(parts[1])) {
    throw fail('GrokBot 源地址必须指向 owner/repository');
  }
  const repo = parts[1].replace(/\.git$/, '');
  return { url: `https://github.com/${parts[0]}/${repo}`, owner: parts[0], repo };
}

function safePath(value) {
  const candidate = typeof value === 'string' && value.trim() ? value.trim() : 'fleet.manifest.json';
  if (!RELATIVE_FILE.test(candidate) || candidate.startsWith('.git/')) throw fail('GrokBot 配置文件路径无效');
  return candidate;
}

function defaultSource() {
  return { id: 'grokbot-fleet-config', url: 'https://github.com/Harzva/grokbot-fleet-config',
    label: 'GrokBot Fleet Config', ref: 'main', path: 'fleet.manifest.json', enabled: true,
    createdAt: null, lastSha: null, lastCheckedAt: null, lastError: null, pending: null };
}
function defaultState() { return { schema: SCHEMA, intervalMs: DEFAULT_INTERVAL_MS, sources: [defaultSource()], audit: [] }; }

function sanitizeBundle(value) {
  const manifestResult = inspectManifest(value);
  if (manifestResult.ok) return { kind: 'manifest', manifest: manifestResult.reference };
  const error = validateBundle(value);
  if (error) throw fail('GitHub 配置不是有效的 Bot Studio 配置包：' + error, 'GROKBOT_SYNC_BUNDLE_INVALID');
  const bots = value.bots.map(bot => exportBot(bot, 'config')).filter(Boolean);
  if (!bots.length) throw fail('GitHub 配置包没有可导入的 Bot', 'GROKBOT_SYNC_BUNDLE_INVALID');
  const shared = value.shared && typeof value.shared === 'object' ? value.shared : {};
  const cleanShared = {
    skills: Array.isArray(shared.skills) ? shared.skills.slice(0, 100).map(skill => ({
      id: text(skill?.id, 80), name: text(skill?.name, 40), desc: text(skill?.desc, 600)
    })).filter(skill => skill.name) : [],
    files: Array.isArray(shared.files) ? shared.files.slice(0, 200).map(file => ({
      id: text(file?.id, 80), name: text(file?.name, 120), size: Number(file?.size) || 0, ts: Number(file?.ts) || 0
    })).filter(file => file.name) : []
  };
  const result = { schema: value.schema, app: 'Bot Studio', appVersion: text(value.appVersion, 40),
    exportedAt: Number(value.exportedAt) || Date.now(), device: 'grokbot-github', mode: 'config', bots, shared: cleanShared };
  if (Array.isArray(value.hiddenBotIds)) result.hiddenBotIds = value.hiddenBotIds.filter(id => typeof id === 'string').slice(0, 200);
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_PENDING_BYTES) throw fail('GitHub 配置包过大', 'GROKBOT_SYNC_BUNDLE_TOO_LARGE');
  return result;
}

class GrokBotSyncService {
  constructor({ dir, fetchImpl = globalThis.fetch, now = () => new Date().toISOString(), intervalMs = DEFAULT_INTERVAL_MS,
    applyBundle = async () => ({ ok: false, code: 'GROKBOT_SYNC_APPLY_UNAVAILABLE' }), token = '', onChange = () => {}, getBots = () => [], requestTimeoutMs = 15000 } = {}) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(dir).root) throw fail('GrokBot 同步需要独立数据目录');
    if (typeof fetchImpl !== 'function') throw fail('GrokBot 同步缺少网络读取器');
    this.dir = path.resolve(dir);
    this.file = path.join(this.dir, 'market', 'grokbot-sources.json');
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.intervalMs = Number.isFinite(intervalMs) && intervalMs >= 1000 ? Math.min(intervalMs, 7 * 24 * 60 * 60 * 1000) : DEFAULT_INTERVAL_MS;
    this.applyBundle = applyBundle;
    this.token = typeof token === 'string' ? token : '';
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.getBots = typeof getBots === 'function' ? getBots : () => [];
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs >= 1000 ? Math.min(requestTimeoutMs, 120000) : 15000;
    this.timer = null;
    try { const persisted = this._read(); if (Number.isFinite(persisted.intervalMs) && persisted.intervalMs >= 1000) this.intervalMs = Math.min(persisted.intervalMs, 7 * 24 * 60 * 60 * 1000); } catch (_) {}
    this.running = false;
    this.inFlight = null;
  }

  _read() {
    for (const target of [this.dir, path.dirname(this.file), this.file]) {
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw fail('GrokBot 源路径无效', 'GROKBOT_SYNC_STATE_INVALID');
    }
    if (!fs.existsSync(this.file)) return defaultState();
    if (fs.lstatSync(this.file).isSymbolicLink() || fs.statSync(this.file).size > 8 * 1024 * 1024) throw fail('GrokBot 源记录无效');
    let state;
    try { state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { throw fail('GrokBot 源记录无法读取，请恢复备份', 'GROKBOT_SYNC_STATE_INVALID'); }
    if (!state || state.schema !== SCHEMA || state.intervalMs !== undefined && (!Number.isFinite(state.intervalMs) || state.intervalMs < 1000 || state.intervalMs > 7 * 24 * 60 * 60 * 1000) || !Array.isArray(state.sources) || !Array.isArray(state.audit) || state.sources.length > MAX_SOURCES || state.audit.length > MAX_AUDIT) throw fail('GrokBot 源记录无效', 'GROKBOT_SYNC_STATE_INVALID');
    const ids = new Set();
    state.sources.forEach(source => {
      if (!source || !ID.test(source.id) || ids.has(source.id)) throw fail('GrokBot 源记录无效', 'GROKBOT_SYNC_STATE_INVALID');
      ids.add(source.id); parseGithubUrl(source.url);
      if (!REF.test(source.ref || 'main') || !RELATIVE_FILE.test(source.path || 'fleet.manifest.json')) throw fail('GrokBot 源记录无效', 'GROKBOT_SYNC_STATE_INVALID');
      if (source.enabled !== false && source.enabled !== true) throw fail('GrokBot 源记录无效', 'GROKBOT_SYNC_STATE_INVALID');
    });
    return state;
  }

  _save(state, event) {
    state.audit = [...state.audit, { at: this.now(), actor: 'desktop-user', ...event }].slice(-MAX_AUDIT);
    writeJson(this.file, state);
    try { this.onChange(this.statusSnapshot()); } catch (_) {}
  }

  sources() { return clone(this._read().sources); }

  status() {
    return this._read().sources.map(source => {
      const pending = source.pending || null;
      let state = source.enabled === false ? 'disabled' : pending ? 'pending_confirmation' : source.lastSha ? 'ok' : 'never_checked';
      if (source.lastError && !pending) state = 'error';
      return { id: source.id, url: source.url, label: source.label, ref: source.ref, path: source.path, enabled: source.enabled,
        state, lastSha: source.lastSha || null, lastCheckedAt: source.lastCheckedAt || null, lastError: source.lastError || null,
        pending: pending ? { id: pending.id, previousSha: pending.previousSha || null, sha: pending.sha, detectedAt: pending.detectedAt,
          commitUrl: pending.commitUrl || null, configDigest: pending.configDigest, kind: pending.kind || 'bundle',
          added: pending.added || [], changed: pending.changed || [], missing: pending.missing || [] } : null };
    });
  }

  add({ url, label, ref = 'main', path: configPath } = {}) {
    const parsed = parseGithubUrl(url);
    const branch = text(ref, 120) || 'main';
    if (!REF.test(branch)) throw fail('GrokBot 分支或标签无效');
    const file = safePath(configPath);
    const state = this._read();
    if (state.sources.length >= MAX_SOURCES) throw fail(`最多保留 ${MAX_SOURCES} 个 GrokBot 源`);
    if (state.sources.some(source => source.url === parsed.url && source.ref === branch && source.path === file)) throw fail('这个 GrokBot 源已存在');
    const source = { id: 'grok-' + randomUUID().replace(/-/g, '').slice(0, 12), url: parsed.url,
      label: text(label, 80).trim() || `${parsed.owner}/${parsed.repo}`, ref: branch, path: file, enabled: true,
      createdAt: this.now(), lastSha: null, lastCheckedAt: null, lastError: null, pending: null };
    state.sources.push(source); this._save(state, { action: 'add-source', id: source.id, url: source.url, ref: branch, path: file });
    return this.status();
  }

  remove(id) {
    const state = this._read();
    state.sources = state.sources.filter(source => source.id !== id);
    this._save(state, { action: 'remove-source', id: text(id, 80) });
    return this.status();
  }

  setEnabled(id, enabled) {
    if (typeof enabled !== 'boolean') throw fail('请明确启用或停用 GrokBot 源');
    const state = this._read(); const source = state.sources.find(item => item.id === id);
    if (!source) throw fail('找不到这个 GrokBot 源', 'GROKBOT_SYNC_SOURCE_NOT_FOUND');
    source.enabled = enabled; this._save(state, { action: enabled ? 'enable-source' : 'disable-source', id }); return this.status();
  }

  async _request(url) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let response; const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout = setTimeout(() => controller?.abort(), this.requestTimeoutMs);
    try { response = await this.fetchImpl(url, { method: 'GET', headers, ...(controller ? { signal: controller.signal } : {}) }); } catch (error) { throw fail('GitHub 读取失败：' + text(error.message, 160), 'GROKBOT_SYNC_NETWORK'); } finally { clearTimeout(timeout); }
    if (!response || !response.ok) throw fail(`GitHub 读取失败（HTTP ${response?.status || 0}）`, response?.status === 404 ? 'GROKBOT_SYNC_NOT_FOUND' : 'GROKBOT_SYNC_NETWORK');
    try { return typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text()); }
    catch (_) { throw fail('GitHub 返回内容不是有效 JSON', 'GROKBOT_SYNC_RESPONSE_INVALID'); }
  }

  async _check(source) {
    const parsed = parseGithubUrl(source.url);
    const apiBase = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
    const commit = await this._request(`${apiBase}/commits/${encodeURIComponent(source.ref)}`);
    const sha = text(commit?.sha, 80);
    if (!/^[a-f0-9]{7,64}$/i.test(sha)) throw fail('GitHub 提交回执缺少有效 SHA', 'GROKBOT_SYNC_RESPONSE_INVALID');
    const content = await this._request(`${apiBase}/contents/${source.path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(sha)}`);
    let bundle = content;
    if (content && typeof content.content === 'string') {
      try { bundle = JSON.parse(Buffer.from(content.content.replace(/\s/g, ''), content.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8')); }
      catch (_) { throw fail('GitHub 配置文件不是有效 JSON', 'GROKBOT_SYNC_BUNDLE_INVALID'); }
    }
    const clean = sanitizeBundle(bundle);
    return { sha: sha.toLowerCase(), commitUrl: text(commit.html_url, 400), payload: clean,
      configDigest: createHash('sha256').update(JSON.stringify(clean)).digest('hex') };
  }

  _manifestDiff(manifest) {
    const remote = new Map((manifest?.bots || []).map(bot => [bot.name, bot]));
    const localBots = Array.isArray(this.getBots()) ? this.getBots() : [];
    const local = new Map(localBots.filter(bot => bot && typeof bot.name === 'string').map(bot => [bot.name, bot]));
    const added = [...remote.keys()].filter(name => !local.has(name));
    const missing = [...local.keys()].filter(name => !remote.has(name));
    const fields = ['title', 'persona', 'section'];
    const changed = [...remote.keys()].filter(name => local.has(name)).map(name => ({ name, fields: fields.filter(field => String(local.get(name)?.[field] || '') !== String(remote.get(name)?.[field] || '')) })).filter(item => item.fields.length).slice(0, 200);
    return { added: added.slice(0, 200), changed, missing: missing.slice(0, 200) };
  }

  async checkSource(id) {
    const state = this._read(); const source = state.sources.find(item => item.id === id);
    if (!source) throw fail('找不到这个 GrokBot 源', 'GROKBOT_SYNC_SOURCE_NOT_FOUND');
    if (source.enabled === false) return this.status().find(item => item.id === id);
    const checkedAt = this.now();
    try {
      const result = await this._check(source);
      const changed = !!source.lastSha && source.lastSha !== result.sha;
      source.lastCheckedAt = checkedAt; source.lastError = null;
      const diff = result.payload.kind === 'manifest' ? this._manifestDiff(result.payload.manifest) : { added: [], changed: [], missing: [] };
      if (changed) source.pending = { id: randomUUID(), previousSha: source.lastSha, sha: result.sha, detectedAt: checkedAt,
        commitUrl: result.commitUrl, configDigest: result.configDigest, kind: result.payload.kind,
        manifest: result.payload.kind === 'manifest' ? result.payload.manifest : null,
        bundle: result.payload.kind === 'bundle' ? result.payload : null, ...diff };
      else if (!source.lastSha) source.lastSha = result.sha;
      else if (source.pending && source.pending.sha === result.sha) source.pending = { ...source.pending,
        manifest: result.payload.kind === 'manifest' ? result.payload.manifest : null,
        bundle: result.payload.kind === 'bundle' ? result.payload : null, configDigest: result.configDigest, commitUrl: result.commitUrl, ...diff };
      this._save(state, { action: 'check-source', id: source.id, sha: result.sha, changed });
      return this.status().find(item => item.id === id);
    } catch (error) {
      source.lastCheckedAt = checkedAt; source.lastError = error.code === 'GROKBOT_SYNC_NETWORK' ? error.message : text(error.message, 240);
      this._save(state, { action: 'check-source', id: source.id, ok: false, code: error.code || 'GROKBOT_SYNC_FAILED' });
      return this.status().find(item => item.id === id);
    }
  }

  async checkAll() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => { const result = []; for (const source of this._read().sources.filter(item => item.enabled !== false)) result.push(await this.checkSource(source.id)); return result; })();
    try { return await this.inFlight; } finally { this.inFlight = null; }
  }

  async confirmChange({ id, changeId, expectedSha, confirmed } = {}) {
    if (confirmed !== true) throw fail('需要明确确认后才能应用 GrokBot 变更', 'GROKBOT_SYNC_CONFIRM_REQUIRED');
    const state = this._read(); const source = state.sources.find(item => item.id === id);
    if (!source) throw fail('找不到这个 GrokBot 源', 'GROKBOT_SYNC_SOURCE_NOT_FOUND');
    const pending = source.pending;
    if (!pending || pending.id !== changeId || (expectedSha && expectedSha !== pending.sha)) throw fail('待确认的 GitHub 变更已过期，请重新检查', 'GROKBOT_SYNC_STALE_CONFIRMATION');
    if (!pending.bundle && !pending.manifest) throw fail('待确认变更缺少配置内容，请重新检查', 'GROKBOT_SYNC_BUNDLE_INVALID');
    const payload = pending.kind === 'manifest' ? { kind: 'manifest', manifest: clone(pending.manifest) } : clone(pending.bundle);
    let result;
    try { result = await this.applyBundle(payload, { source: clone({ id: source.id, url: source.url, ref: source.ref, path: source.path }), previousSha: pending.previousSha, sha: pending.sha }); }
    catch (error) { throw fail('应用 GrokBot 配置失败：' + text(error.message, 200), 'GROKBOT_SYNC_APPLY_FAILED'); }
    if (!result || result.ok === false) throw fail(result?.message || '应用 GrokBot 配置失败', result?.code || 'GROKBOT_SYNC_APPLY_FAILED');
    source.lastSha = pending.sha; source.lastCheckedAt = this.now(); source.lastError = null; source.pending = null;
    this._save(state, { action: 'confirm-change', id: source.id, sha: source.lastSha, changeId: pending.id });
    return { ok: true, applied: true, result, source: this.status().find(item => item.id === id) };
  }

  statusSnapshot() { return { running: this.running, intervalMs: this.intervalMs, autoApply: false, sources: this.status() }; }
  configure(request = {}) {
    if (request.intervalMs !== undefined) {
      const value = Number(request.intervalMs);
      if (!Number.isFinite(value) || value < 1000 || value > 7 * 24 * 60 * 60 * 1000) throw fail('同步间隔无效');
      this.intervalMs = value; const intervalState = this._read(); intervalState.intervalMs = value; this._save(intervalState, { action: 'set-interval', intervalMs: value }); if (this.running) { this.stop(); this.start(); }
    }
    if (request.action === 'add' || request.url || request.source?.url) return this.add(request.source || request);
    if (request.action === 'remove') return this.remove(request.id);
    if (request.action === 'enable' || request.action === 'disable') return this.setEnabled(request.id, request.action === 'enable');
    if (request.action === 'set' || request.action === 'update' || request.source) {
      request = request.source || request;
      const state = this._read(); const source = state.sources.find(item => item.id === request.id);
      if (!source) throw fail('找不到这个 GrokBot 源', 'GROKBOT_SYNC_SOURCE_NOT_FOUND');
      if (request.ref !== undefined) { source.ref = text(request.ref, 120); if (!REF.test(source.ref)) throw fail('GrokBot 分支或标签无效'); }
      if (request.path !== undefined) source.path = safePath(request.path);
      if (request.label !== undefined) source.label = text(request.label, 80).trim() || source.label;
      if (request.enabled !== undefined) { if (typeof request.enabled !== 'boolean') throw fail('请明确启用或停用 GrokBot 源'); source.enabled = request.enabled; }
      this._save(state, { action: 'configure-source', id: source.id }); return this.statusSnapshot();
    }
    return this.statusSnapshot();
  }

  start() {
    if (this.running) return this.status();
    this.running = true;
    this.timer = setInterval(() => { this.checkAll().catch(() => {}); }, this.intervalMs);
    this.timer.unref?.();
    return this.status();
  }

  stop() { this.running = false; if (this.timer) clearInterval(this.timer); this.timer = null; }
  close() { this.stop(); }
}

function registerGrokBotSyncIpc({ handle, assertOpen, sync }) {
  const methods = {
    status: () => sync.statusSnapshot(),
    sources: () => sync.status(),
    configure: request => sync.configure(request),
    check: request => request?.id ? sync.checkSource(request.id) : sync.checkAll(),
    apply: request => sync.confirmChange(request),
    addSource: request => sync.add(request),
    removeSource: request => sync.remove(request?.id),
    setSourceEnabled: request => sync.setEnabled(request?.id, request?.enabled === true),
    checkSource: request => sync.checkSource(request?.id),
    checkAll: () => sync.checkAll(),
    confirmChange: request => sync.confirmChange(request),
    start: () => sync.start(),
    stop: () => { sync.stop(); return sync.status(); }
  };
  for (const [method, invoke] of Object.entries(methods)) {
    handle('grokbot-sync:' + method, async (_event, request) => {
      try { assertOpen(); return { ok: true, data: await invoke(request || {}) }; }
      catch (error) { return { ok: false, code: error.code || 'GROKBOT_SYNC_FAILED', message: error.message }; }
    });
  }
}

module.exports = { GrokBotSyncService, createGrokBotSyncService: options => new GrokBotSyncService(options), registerGrokBotSyncIpc,
  DEFAULT_INTERVAL_MS, SCHEMA, parseGithubUrl, sanitizeBundle };
