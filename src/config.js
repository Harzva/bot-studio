/**
 * 配置：API Key / Base URL
 * - 存在 userData/config.json，权限 0600（仅当前用户可读）
 * - 也可以走环境变量（XAI_API_KEY / GROK_API_KEY + GROK_API_BASE），适合 CI 与本地试跑
 * - 对外只暴露掩码，明文永不经过渲染层
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeJson } = require('./persistence');
const { ratesFrom } = require('./usage');

function mask(key) {
  if (!key) return '';
  const k = String(key);
  if (k.length <= 8) return '••••';
  return k.slice(0, 3) + '••••••' + k.slice(-4);
}

function nodeOrigin(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.origin : '';
  } catch (e) { return ''; }
}

function validProfileId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) &&
    !['constructor', 'prototype', '__proto__'].includes(value);
}

function configError(message, code) {
  return Object.assign(new Error(message), { code });
}

function apiBaseUrl(value) {
  const text = String(value || '').trim();
  if (!text || !nodeOrigin(text)) throw configError('Base URL 需为 http/https 地址，不能包含账号、查询参数或片段', 'INVALID_BASE_URL');
  return text.replace(/\/+$/, '');
}

/**
 * 价格是「元 / 百万 token」，用户自己填（厂商价目会变，内置一张表必然说错）。
 * 留空就是没设价格 —— 界面显示「金额未设置」，不显示 0。
 */
function priceFields(source) {
  const s = source || {};
  return {
    priceIn: typeof s.priceIn === 'number' ? s.priceIn : null,
    priceOut: typeof s.priceOut === 'number' ? s.priceOut : null
  };
}

/** 解析用户填的价格：空 = 清除，非法 = NaN（由调用方拒绝） */
function parsePrice(value) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 1e6) return NaN;
  return Math.round(n * 1e6) / 1e6;
}

function profileView(profile) {
  const key = String(profile.apiKey || '');
  return {
    id: profile.id,
    name: String(profile.name || profile.id),
    baseUrl: String(profile.baseUrl || ''),
    model: String(profile.model || ''),
    hasKey: !!key,
    apiKeyMasked: mask(key),
    ...priceFields(profile)
  };
}

class Config {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'config.json');
    this.data = this._read();
  }

  _read() {
    const result = readJson(this.file, {}, (j) => j && typeof j === 'object' && !Array.isArray(j));
    this.lastError = result.warning;
    return result.value;
  }

  _write() {
    try {
      writeJson(this.file, this.data);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 渲染层可见的安全视图 */
  view() {
    const eff = this.effective();
    return {
      hasKey: !!eff.apiKey,
      apiKeyMasked: mask(eff.apiKey),
      baseUrl: eff.baseUrl,
      model: eff.model || '',
      source: eff.source,
      activeProfileId: String(this.data.activeProfileId || ''),
      profiles: this._profiles().map(profileView),
      ...priceFields(this.data),
      summaryModel: this.data.summaryModel || 'grok-3-mini',
      configPath: this.file,
      node: this.nodeView()
    };
  }

  /** 云上节点 / 共享仓库：令牌只回掩码，明文留在主进程 */
  nodeView() {
    const n = this.data.node || {};
    const token = String(n.token || '');
    return {
      url: String(n.url || ''),
      hasToken: !!token,
      tokenMasked: token ? mask(token) : '',
      vaultDir: String(this.data.vaultDir || ''),
      device: String(this.data.device || '')
    };
  }

  /** 价格（元 / 百万 token）：没有价格就返回 null，不要拿 0 冒充「免费」。 */
  rates(profileId) {
    const id = profileId === undefined || profileId === '' ? this.data.activeProfileId : profileId;
    if (id) {
      const profile = this._profiles().find((p) => p.id === id);
      return profile ? ratesFrom(profile) : null;
    }
    return ratesFrom(this.data);
  }

  /** 主进程内部使用 */
  nodeConfig(override) {
    const n = this.data.node || {};
    const o = override || {};
    const url = typeof o.url === 'string' ? o.url.trim() : String(n.url || '');
    const explicit = typeof o.token === 'string' ? o.token.trim() : '';
    // A blank token means keep the saved credential only at the same origin.
    // Testing or saving another host must never disclose the old host's token.
    const sameOrigin = nodeOrigin(url) && nodeOrigin(url) === nodeOrigin(n.url);
    return { url, token: explicit || (!o.clearToken && sameOrigin ? String(n.token || '') : '') };
  }

  setNode(patch) {
    const p = patch || {};
    const before = JSON.parse(JSON.stringify(this.data));
    const node = { ...(this.data.node || {}) };
    if (typeof p.url === 'string') {
      const v = p.url.trim();
      if (!v) delete node.url;
      else {
        let u;
        try { u = new URL(v); } catch (e) {
          return { ok: false, message: '节点地址格式不对，例如 http://100.64.0.5:4718' };
        }
        if (!nodeOrigin(v)) {
          return { ok: false, message: '节点地址只能是 http/https，且不能带账号、查询参数或片段' };
        }
        node.url = u.origin + u.pathname.replace(/\/+$/, '');
      }
    }
    if (nodeOrigin(node.url) !== nodeOrigin(before.node && before.node.url)) delete node.token;
    if (typeof p.token === 'string') {
      const v = p.token.trim();
      if (v) node.token = v;
      else if (p.clearToken) delete node.token;
    }
    this.data.node = node;
    if (typeof p.vaultDir === 'string') {
      const v = p.vaultDir.trim();
      if (v) this.data.vaultDir = v;
      else delete this.data.vaultDir;
    }
    if (typeof p.device === 'string' && p.device.trim()) this.data.device = p.device.trim().slice(0, 40);
    if (!this._write()) {
      this.data = before;
      return { ok: false, message: '配置保存失败，请检查数据目录的权限和磁盘空间' };
    }
    return { ok: true, ...this.nodeView() };
  }

  _profiles() {
    return Array.isArray(this.data.profiles) ? this.data.profiles.filter(p => p && typeof p === 'object' && validProfileId(p.id)) : [];
  }

  _profile(id) {
    const profile = validProfileId(id) && this._profiles().find(p => p.id === id);
    if (!profile) throw configError('找不到这个 API 配置：' + String(id).slice(0, 80), 'PROFILE_NOT_FOUND');
    return profile;
  }

  /** 主进程内部使用；命名配置绝不借用 legacy 或环境变量中的凭据。 */
  effective(profileId) {
    const id = profileId === undefined || profileId === '' ? this.data.activeProfileId : profileId;
    if (id) {
      const profile = this._profile(id);
      return {
        apiKey: String(profile.apiKey || ''),
        baseUrl: String(profile.baseUrl || ''),
        model: String(profile.model || ''),
        profileId: profile.id,
        source: profile.apiKey ? 'profile' : 'none',
        telegramApiBase: this.data.telegramApiBase || process.env.GROKBOT_TG_API || ''
      };
    }
    if (profileId !== undefined && profileId !== '') throw configError('API 配置 ID 无效', 'PROFILE_NOT_FOUND');
    const envKey = process.env.OPENBOT_API_KEY || process.env.XAI_API_KEY || process.env.GROK_API_KEY || '';
    const storedKey = this.data.apiKey || '';
    const apiKey = storedKey || envKey;
    const baseUrl =
      this.data.baseUrl ||
      process.env.OPENBOT_API_BASE ||
      process.env.GROK_API_BASE ||
      'https://api.x.ai/v1';
    return {
      apiKey,
      baseUrl,
      model: '',
      profileId: '',
      source: storedKey ? 'file' : (envKey ? 'env' : 'none'),
      // 测试与自建网关用：不配就是官方地址
      telegramApiBase:
        this.data.telegramApiBase || process.env.GROKBOT_TG_API || ''
    };
  }

  /** 保存一套命名 API 配置，不隐式切换正在使用的服务。 */
  upsertProfile(patch) {
    const p = patch || {};
    if (!validProfileId(p.id)) return { ok: false, code: 'INVALID_PROFILE_ID', message: 'API 配置 ID 需为 1–64 个字母、数字、下划线或连字符' };
    const profiles = this._profiles().slice();
    const index = profiles.findIndex(item => item.id === p.id);
    const previous = index >= 0 ? profiles[index] : null;
    if (!previous && profiles.length >= 50) return { ok: false, code: 'PROFILE_LIMIT', message: '最多保存 50 套 API 配置' };
    let baseUrl;
    try { baseUrl = apiBaseUrl(typeof p.baseUrl === 'string' ? p.baseUrl : previous && previous.baseUrl); }
    catch (error) { return { ok: false, code: error.code, message: error.message }; }
    if (p.apiKey != null && typeof p.apiKey !== 'string') return { ok: false, code: 'INVALID_API_KEY', message: 'API Key 必须是文字' };
    if (p.model != null && typeof p.model !== 'string') return { ok: false, code: 'INVALID_MODEL', message: '模型名称必须是文字' };
    const prices = {};
    for (const field of ['priceIn', 'priceOut']) {
      if (!(field in p)) continue;
      const parsed = parsePrice(p[field]);
      if (Number.isNaN(parsed)) return { ok: false, code: 'INVALID_PRICE', message: '价格要填数字（元 / 百万 token），留空表示不计算金额' };
      prices[field] = parsed;
    }
    const explicitKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
    const sameOrigin = previous && nodeOrigin(baseUrl) === nodeOrigin(previous.baseUrl);
    const nextProfile = {
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 80) : String(previous && previous.name || p.id),
      baseUrl,
      apiKey: p.clearKey === true ? '' : (explicitKey || (sameOrigin ? String(previous.apiKey || '') : '')),
      model: typeof p.model === 'string' ? p.model.trim().slice(0, 160) : String(previous && previous.model || '')
    };
    for (const field of ['priceIn', 'priceOut']) {
      const value = field in prices ? prices[field] : (previous ? previous[field] : null);
      if (typeof value === 'number') nextProfile[field] = value;
    }
    if (index >= 0) profiles[index] = nextProfile;
    else profiles.push(nextProfile);
    const before = this.data;
    this.data = { ...before, profiles };
    if (!this._write()) {
      this.data = before;
      return { ok: false, code: 'CONFIG_WRITE_FAILED', message: '配置保存失败，请检查数据目录的权限和磁盘空间' };
    }
    return { ok: true, ...this.view(), profile: profileView(nextProfile) };
  }

  /** 空 ID 显式恢复 legacy 配置；其它未知 ID 均拒绝。 */
  selectProfile(id) {
    if (id !== '') {
      try { this._profile(id); }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    }
    const before = this.data;
    this.data = { ...before, activeProfileId: id };
    if (!this._write()) {
      this.data = before;
      return { ok: false, code: 'CONFIG_WRITE_FAILED', message: '配置保存失败，请检查数据目录的权限和磁盘空间' };
    }
    return { ok: true, ...this.view() };
  }

  /** 临时测试连接，只解析，不保存；跨 origin 时必须显式提供该地址的 Key。 */
  resolveConnection(patch) {
    const p = patch || {};
    if (p.apiKey != null && typeof p.apiKey !== 'string') throw configError('API Key 必须是文字', 'INVALID_API_KEY');
    const saved = this.effective(p.profileId);
    const baseUrl = apiBaseUrl(typeof p.baseUrl === 'string' && p.baseUrl.trim() ? p.baseUrl : saved.baseUrl);
    const explicitKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
    const sameOrigin = nodeOrigin(baseUrl) === nodeOrigin(saved.baseUrl);
    const apiKey = p.clearKey === true ? '' : (explicitKey || (sameOrigin ? saved.apiKey : ''));
    return {
      ...saved,
      baseUrl,
      apiKey,
      model: typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 160) : saved.model,
      source: apiKey ? (explicitKey ? 'input' : saved.source) : 'none'
    };
  }

  set(patch) {
    const p = patch || {};
    const before = this.data;
    this.data = { ...before };
    if (typeof p.baseUrl === 'string' && p.baseUrl.trim()) {
      try {
        const u = new URL(p.baseUrl.trim());
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error();
      } catch (e) { this.data = before; return { ok: false, message: 'Base URL 需为 http/https 地址，不能包含账号、查询参数或片段' }; }
    }
    if (typeof p.apiKey === 'string') {
      const v = p.apiKey.trim();
      if (v) this.data.apiKey = v;
      else delete this.data.apiKey;   // 空串 = 清除
    }
    if (typeof p.baseUrl === 'string') {
      const v = p.baseUrl.trim();
      if (v) this.data.baseUrl = v;
      else delete this.data.baseUrl;
    }
    if (typeof p.summaryModel === 'string' && p.summaryModel.trim()) {
      this.data.summaryModel = p.summaryModel.trim();
    }
    for (const field of ['priceIn', 'priceOut']) {
      if (!(field in p)) continue;
      const parsed = parsePrice(p[field]);
      if (Number.isNaN(parsed)) { this.data = before; return { ok: false, code: 'INVALID_PRICE', message: '价格要填数字（元 / 百万 token），留空表示不计算金额' }; }
      if (parsed == null) delete this.data[field];
      else this.data[field] = parsed;
    }
    if (typeof p.telegramApiBase === 'string') {
      const v = p.telegramApiBase.trim();
      if (v) this.data.telegramApiBase = v;
      else delete this.data.telegramApiBase;
    }
    if (!this._write()) {
      this.data = before;
      return { ok: false, message: '配置保存失败，请检查数据目录的权限和磁盘空间' };
    }
    return { ok: true, ...this.view() };
  }
}

module.exports = { Config, mask };
