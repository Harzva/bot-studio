/**
 * 配置：API Key / Base URL
 * - 存在 userData/config.json，权限 0600（仅当前用户可读）
 * - 也可以走环境变量（XAI_API_KEY / GROK_API_KEY + GROK_API_BASE），适合 CI 与本地试跑
 * - 对外只暴露掩码，明文永不经过渲染层
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');
const { DEFAULT_API_BASE_URL, DEFAULT_API_MODEL } = require('./api-defaults');
const planProvider = require('./chatgpt-plan-provider');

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
const validNodeId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);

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

function profileView(profile) {
  const key = String(profile.apiKey || '');
  return {
    id: profile.id,
    name: String(profile.name || profile.id),
    baseUrl: String(profile.baseUrl || ''),
    model: String(profile.model || ''),
    hasKey: !!key,
    apiKeyMasked: mask(key)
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

  initializeEmptyStudioVault() {
    if (this.lastError || Object.keys(this.data).length) return false;
    this.data = { studioVaultInitialization: 'empty' };
    if (this._write()) return true;
    this.data = {};
    return false;
  }

  /** 渲染层可见的安全视图 */
  view() {
    const eff = this.effective();
    // Profile-only installations predate the new default connection. Their
    // implicit global summary must not change merely because no legacy key exists.
    const defaultSummary = this.data.defaultApiModel || !this._profiles().length ? this.effectiveDefault().model : '';
    return {
      hasKey: !!eff.apiKey,
      apiKeyMasked: mask(eff.apiKey),
      baseUrl: eff.baseUrl,
      model: eff.model || '',
      source: eff.source,
      activeProfileId: String(this.data.activeProfileId || ''),
      profiles: this._profiles().map(profileView),
      summaryModel: this.data.summaryModel || defaultSummary || 'grok-3-mini',
      preferLan:this.data.preferLan===true,
      configPath: this.file,
      node: this.nodeView()
    };
  }

  /** Legacy connections migrate in memory and are persisted by the next explicit write. */
  nodeConfigs() {
    if (this.data.nodes !== undefined) {
      const nodes = this.data.nodes;
      if (!Array.isArray(nodes) || nodes.length > 50 || nodes.some(n => !n || typeof n !== 'object' ||
        !validNodeId(n.id) || n.hostId && !validNodeId(n.hostId)) || new Set(nodes.map(n => n.id)).size !== nodes.length ||
        new Set(nodes.filter(n => n.hostId).map(n => n.hostId)).size !== nodes.filter(n => n.hostId).length) {
        throw configError('云端主机配置身份重复或格式无效，请核查配置', 'INVALID_NODE_CONFIG');
      }
      return nodes.map(n => ({ id: n.id, hostId: String(n.hostId || ''), name: String(n.name || n.hostId || n.id),
        url: String(n.url || ''), token: String(n.token || '') }));
    }
    const n = this.data.node;
    return n && typeof n === 'object' && (n.url || n.token) ? [{ id: 'legacy', hostId: String(n.hostId || ''),
      name: String(n.name || 'Cloud host'), url: String(n.url || ''), token: String(n.token || '') }] : [];
  }

  _defaultNodeId() {
    const nodes = this.nodeConfigs();
    return this.data.defaultNodeId || nodes[0]?.id || '';
  }

  _node(id) {
    const selected = id === undefined || id === '' ? this._defaultNodeId() : id;
    const node = this.nodeConfigs().find(n => n.id === selected);
    if (!node && selected) throw configError('找不到这个云端主机', 'NODE_NOT_FOUND');
    return node || { id: '', hostId: '', name: '', url: '', token: '' };
  }

  /** Safe selected view plus the saved hosts. Tokens never enter renderer data. */
  nodeView(id) {
    const safe = n => ({ id: n.id, hostId: n.hostId, name: n.name, url: n.url,
      hasToken: !!n.token, tokenMasked: n.token ? mask(n.token) : '' });
    return { ...safe(this._node(id)), defaultNodeId: this._defaultNodeId(), nodes: this.nodeConfigs().map(safe),
      vaultDir: String(this.data.vaultDir || ''), device: String(this.data.device || '') };
  }

  /** Main process only. A test URL can borrow credentials only from its selected origin. */
  nodeConfig(override, id) {
    const o = override || {}, n = this._node(id === undefined ? o.id : id);
    const url = typeof o.url === 'string' ? o.url.trim() : n.url;
    const explicit = typeof o.token === 'string' ? o.token.trim() : '';
    const sameOrigin = nodeOrigin(url) && nodeOrigin(url) === nodeOrigin(n.url);
    return { id: n.id, hostId: n.hostId, name: n.name, url,
      token: explicit || (!o.clearToken && sameOrigin ? n.token : '') };
  }

  _saveNodes(nodes, defaultNodeId, before, selectedId) {
    this.data.nodes = nodes;
    this.data.defaultNodeId = defaultNodeId;
    // Keep the old on-disk reader contract while the authoritative list is nodes.
    const selected = nodes.find(n => n.id === defaultNodeId);
    this.data.node = selected ? { ...selected } : {};
    if (!this._write()) {
      this.data = before;
      return { ok: false, message: '配置保存失败，请检查数据目录的权限和磁盘空间' };
    }
    return { ok: true, nodeId: selectedId || defaultNodeId, ...this.nodeView(selectedId) };
  }

  setNode(patch) { return this._setNode(patch || {}, false); }
  upsertNode(patch) { return this._setNode(patch || {}, true); }

  _setNode(p, upsert) {
    const before = structuredClone(this.data), nodes = this.nodeConfigs();
    if (!nodes.length && !upsert && !['id', 'hostId', 'name', 'url', 'token', 'clearToken'].some(key => Object.hasOwn(p, key))) {
      if (typeof p.vaultDir === 'string') {
        if (p.vaultDir.trim()) this.data.vaultDir = p.vaultDir.trim(); else delete this.data.vaultDir;
      }
      if (typeof p.device === 'string' && p.device.trim()) this.data.device = p.device.trim().slice(0, 40);
      return this._saveNodes([], '', before, '');
    }
    const id = p.id || (upsert ? p.hostId : this._defaultNodeId()) || 'node_' + crypto.randomUUID();
    if (!validNodeId(id)) return { ok: false, message: '云端主机 ID 无效' };
    const old = nodes.find(n => n.id === id);
    if (!old && nodes.length >= 50) return { ok: false, code: 'NODE_LIMIT', message: '最多保存 50 个云端主机' };
    if (!old && !upsert && p.id) return { ok: false, code: 'NODE_NOT_FOUND', message: '找不到这个云端主机' };
    const node = { id, hostId: '', name: 'Cloud host', url: '', token: '', ...old };
    if (typeof p.hostId === 'string') {
      if (!validNodeId(p.hostId)) return { ok: false, message: '云端执行主机身份无效' };
      if (node.hostId && node.hostId !== p.hostId) return { ok: false, code: 'REMOTE_TARGET_MISMATCH', message: '已保存主机身份已变化，请新增主机并重新核查 Bot 归属' };
      if (nodes.some(n => n.id !== id && n.hostId === p.hostId)) return { ok: false, code: 'DUPLICATE_NODE_HOST', message: '这个执行主机已经保存，请更新原有连接' };
      node.hostId = p.hostId;
    }
    if (typeof p.name === 'string' && p.name.trim()) node.name = p.name.trim().slice(0, 120);
    if (typeof p.url === 'string') {
      const v = p.url.trim();
      if (!v) node.url = '';
      else {
        if (!nodeOrigin(v)) return { ok: false, message: '节点地址只能是 http/https，且不能带账号、查询参数或片段' };
        const u = new URL(v); node.url = u.origin + u.pathname.replace(/\/+$/, '');
      }
    }
    if (nodeOrigin(node.url) !== nodeOrigin(old?.url)) node.token = '';
    if (typeof p.token === 'string' && (p.token.trim() || p.clearToken)) node.token = p.token.trim();
    if (!node.url) node.token = '';
    if (old) nodes[nodes.indexOf(old)] = node; else nodes.push(node);
    if (typeof p.vaultDir === 'string') {
      if (p.vaultDir.trim()) this.data.vaultDir = p.vaultDir.trim(); else delete this.data.vaultDir;
    }
    if (typeof p.device === 'string' && p.device.trim()) this.data.device = p.device.trim().slice(0, 40);
    return this._saveNodes(nodes, p.makeDefault === true || !this._defaultNodeId() ? id : this._defaultNodeId(), before, id);
  }

  setDefaultNode(id) {
    if (!this.nodeConfigs().some(n => n.id === id)) return { ok: false, code: 'NODE_NOT_FOUND', message: '找不到这个云端主机' };
    return this._saveNodes(this.nodeConfigs(), id, structuredClone(this.data), id);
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
    if (planProvider.reserved(id)) {
      if (profileId !== id || !planProvider.accountIdOf(id)) throw configError('订阅账号不能作为全局 API Key 配置', 'CHATGPT_SOURCE_INVALID');
      return { profileId: id, source: 'chatgpt-plan', apiKey: '', baseUrl: 'https://api.openai.com/v1', model: '',
        telegramApiBase: this.data.telegramApiBase || process.env.GROKBOT_TG_API || '' };
    }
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
    return this.effectiveDefault();
  }

  // An explicit legacy connection reference must not follow a later change
  // to activeProfileId. Credentials remain in the original configuration.
  effectiveDefault() {
    const envKey = process.env.OPENBOT_API_KEY || process.env.XAI_API_KEY || process.env.GROK_API_KEY || '';
    const storedKey = this.data.apiKey || '';
    const apiKey = storedKey || envKey;
    const configuredBaseUrl =
      this.data.baseUrl ||
      process.env.OPENBOT_API_BASE ||
      process.env.GROK_API_BASE ||
      '';
    // A key-only legacy connection already had an implicit xAI origin. Never
    // send its credential to a different provider when product defaults change.
    const fresh = !apiKey && !configuredBaseUrl;
    const baseUrl = configuredBaseUrl || (fresh ? DEFAULT_API_BASE_URL : 'https://api.x.ai/v1');
    return {
      apiKey,
      baseUrl,
      model: String(this.data.defaultApiModel || (fresh ? DEFAULT_API_MODEL : '')),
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
    if (!validProfileId(p.id) || planProvider.reserved(p.id)) return { ok: false, code: 'INVALID_PROFILE_ID', message: 'API 配置 ID 需为 1–64 个字母、数字、下划线或连字符' };
    const profiles = this._profiles().slice();
    const index = profiles.findIndex(item => item.id === p.id);
    const previous = index >= 0 ? profiles[index] : null;
    if (!previous && profiles.length >= 50) return { ok: false, code: 'PROFILE_LIMIT', message: '最多保存 50 套 API 配置' };
    let baseUrl;
    try { baseUrl = apiBaseUrl(typeof p.baseUrl === 'string' ? p.baseUrl : previous && previous.baseUrl); }
    catch (error) { return { ok: false, code: error.code, message: error.message }; }
    if (p.apiKey != null && typeof p.apiKey !== 'string') return { ok: false, code: 'INVALID_API_KEY', message: 'API Key 必须是文字' };
    if (p.model != null && typeof p.model !== 'string') return { ok: false, code: 'INVALID_MODEL', message: '模型名称必须是文字' };
    const explicitKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
    const sameOrigin = previous && nodeOrigin(baseUrl) === nodeOrigin(previous.baseUrl);
    const nextProfile = {
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 80) : String(previous && previous.name || p.id),
      baseUrl,
      apiKey: p.clearKey === true ? '' : (explicitKey || (sameOrigin ? String(previous.apiKey || '') : '')),
      model: typeof p.model === 'string' ? p.model.trim().slice(0, 160) : String(previous && previous.model || '')
    };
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
    if (planProvider.reserved(id)) return { ok: false, code: 'CHATGPT_SOURCE_INVALID', message: '订阅仅通过 Bot 执行器绑定。' };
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
    if (saved.source === 'chatgpt-plan') throw configError('订阅账号不支持 API Key 连接测试', 'CHATGPT_SOURCE_INVALID');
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
    const initialDefaults = this.effectiveDefault();
    const initializeConnection = !before.defaultApiModel && initialDefaults.model === DEFAULT_API_MODEL &&
      ((typeof p.apiKey === 'string' && p.apiKey.trim()) || (typeof p.baseUrl === 'string' && p.baseUrl.trim()));
    if(Object.hasOwn(p,'preferLan')&&typeof p.preferLan!=='boolean')return{ok:false,code:'INVALID_LAN_PREFERENCE',message:'局域网优先设置无效'};
    this.data = { ...before };
    if(Object.hasOwn(p,'preferLan'))this.data.preferLan=p.preferLan;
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
    if (initializeConnection) {
      // Pin the first connection before its saved key makes it look like a
      // preexisting key-only legacy connection on the next read/reopen.
      this.data.baseUrl = this.data.baseUrl || initialDefaults.baseUrl;
      this.data.defaultApiModel = DEFAULT_API_MODEL;
      if (!this.data.summaryModel) this.data.summaryModel = DEFAULT_API_MODEL;
    }
    if (typeof p.summaryModel === 'string' && p.summaryModel.trim()) {
      this.data.summaryModel = p.summaryModel.trim();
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
