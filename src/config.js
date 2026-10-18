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
      source: eff.source,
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

  /** 主进程内部使用：真实 key 与生效的 base url */
  effective() {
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
      source: storedKey ? 'file' : (envKey ? 'env' : 'none'),
      // 测试与自建网关用：不配就是官方地址
      telegramApiBase:
        this.data.telegramApiBase || process.env.GROKBOT_TG_API || ''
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
