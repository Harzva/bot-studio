/**
 * 凭据网关：把「账号 / 密码 / API Key」集中存在自己的机器上，按名字发给智能体用。
 *
 * 定位：Composio / agentkey 那类服务的开源自建版，但只做最小的一件事——
 * 凭据留在自己的磁盘上（加密），智能体拿「作用域令牌」按名字取用，不再各自存明文。
 *
 * 安全口径（不吹）：
 * - 落盘加密：scrypt(主口令, salt) → AES-256-GCM，每条凭据独立 IV。主口令不落盘。
 * - 智能体令牌只存 SHA-256 摘要，原文只在创建时返回一次。
 * - 令牌只对 allow 列表里的名字有效；`*` 表示全部（创建时明确选择，默认不给）。
 * - 主口令丢了就解不开（没有任何后门），这是设计而非缺陷；换来的是磁盘被拷走也读不到。
 * - 这是「自己的服务器上、自己的账号」的便利工具，不替代操作系统的密钥链与磁盘加密。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');

const VERSION = 1;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const CHECK_TEXT = 'openbot-keys-ok';
const MAX_VALUE = 64 * 1024;

function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

function deriveKey(passphrase, salt) {
  if (!passphrase) throw new Error('缺少主口令');
  return crypto.scryptSync(String(passphrase), salt, 32, SCRYPT);
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return { v: 1, iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) };
}

function decrypt(key, payload) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(payload.iv));
    decipher.setAuthTag(unb64(payload.tag));
    return Buffer.concat([decipher.update(unb64(payload.data)), decipher.final()]).toString('utf8');
  } catch (e) {
    throw new Error('主口令不对，或凭据文件已被改动');
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) &&
    !['__proto__', 'constructor', 'prototype'].includes(name);
}

class KeyStore {
  /**
   * @param {object} opts
   * @param {string} opts.dir          数据目录（keys.json 落这里）
   * @param {string} opts.passphrase   主口令（服务端从环境变量 / 受保护的文件读取）
   */
  constructor(opts) {
    const o = opts || {};
    this.dir = o.dir;
    this.file = path.join(this.dir, 'keys.json');
    this.passphrase = String(o.passphrase || '');
    this._key = null;
    this.data = readJson(this.file, { version: VERSION, salt: '', entries: {}, agents: {} }, (d) =>
      d && typeof d === 'object' && d.entries && typeof d.entries === 'object').value;
    this.lastError = '';
    this.ready = false;
    this.error = '';
  }

  /** 初始化或校验主口令；不写盘就不算 ready */
  unlock() {
    if (this.ready) return { ok: true };
    if (!this.passphrase) {
      this.error = '没有设置主口令（OPENBOT_KEYS_PASSPHRASE），凭据网关不可用';
      return { ok: false, message: this.error };
    }
    try {
      if (!this.data.salt) {
        this.data.salt = b64(crypto.randomBytes(16));
        this._key = deriveKey(this.passphrase, unb64(this.data.salt));
        this.data.check = encrypt(this._key, CHECK_TEXT);
        this.data.entries = this.data.entries || {};
        this.data.agents = this.data.agents || {};
        if (!this._persist()) return { ok: false, message: this.lastError || '凭据文件写入失败' };
        this.ready = true;
        return { ok: true, created: true };
      }
      this._key = deriveKey(this.passphrase, unb64(this.data.salt));
      const probe = decrypt(this._key, this.data.check || {});
      if (probe !== CHECK_TEXT) throw new Error('校验串不匹配');
      this.data.entries = this.data.entries || {};
      this.data.agents = this.data.agents || {};
      this.ready = true;
      return { ok: true };
    } catch (e) {
      this._key = null;
      this.ready = false;
      this.error = e.message;
      return { ok: false, message: e.message };
    }
  }

  _persist() {
    try {
      writeJson(this.file, {
        version: VERSION,
        salt: this.data.salt,
        check: this.data.check,
        entries: this.data.entries,
        agents: this.data.agents
      });
      return true;
    } catch (e) {
      this.lastError = e.message;
      return false;
    }
  }

  set(name, value, note) {
    const u = this.unlock();
    if (!u.ok) return u;
    if (!validName(name)) return { ok: false, message: '名字只能用字母、数字、点、下划线或短横线（最多 64）' };
    const v = String(value == null ? '' : value);
    if (!v) return { ok: false, message: '值是空的' };
    if (v.length > MAX_VALUE) return { ok: false, message: '凭据太长（上限 64KB）' };
    const payload = encrypt(this._key, v);
    const before = this.data.entries[name];
    this.data.entries[name] = { note: String(note || '').slice(0, 200), updatedAt: Date.now(), payload };
    if (!this._persist()) {
      if (before) this.data.entries[name] = before; else delete this.data.entries[name];
      return { ok: false, message: this.lastError || '写入失败' };
    }
    return { ok: true, name, note: this.data.entries[name].note, updatedAt: this.data.entries[name].updatedAt };
  }

  /** 只有名字与更新时间，给界面看 */
  list() {
    return Object.keys(this.data.entries || {}).map((name) => ({
      name,
      note: this.data.entries[name].note || '',
      updatedAt: this.data.entries[name].updatedAt || 0
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name) {
    const u = this.unlock();
    if (!u.ok) return u;
    const entry = (this.data.entries || {})[name];
    if (!entry) return { ok: false, message: '没有这个名字的凭据' };
    try {
      return { ok: true, name, value: decrypt(this._key, entry.payload), note: entry.note || '' };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  remove(name) {
    const entry = (this.data.entries || {})[name];
    if (!entry) return { ok: false, message: '没有这个名字的凭据' };
    delete this.data.entries[name];
    this._persist();
    return { ok: true, name };
  }

  /* ---------------- 智能体令牌 ---------------- */

  createAgent(label, allow) {
    const names = (Array.isArray(allow) ? allow : [])
      .map((n) => String(n).trim())
      .filter((n) => n === '*' || validName(n));
    if (!names.length) return { ok: false, message: '至少指定一个可访问的凭据名（或用 * 表示全部）' };
    const token = 'obk_' + crypto.randomBytes(24).toString('base64url');
    const hash = tokenHash(token);
    this.data.agents = this.data.agents || {};
    this.data.agents[hash] = {
      label: String(label || 'agent').slice(0, 60),
      allow: Array.from(new Set(names)),
      createdAt: Date.now()
    };
    if (!this._persist()) return { ok: false, message: this.lastError || '写入失败' };
    // 原文只在这一刻返回一次
    return { ok: true, token, label: this.data.agents[hash].label, allow: this.data.agents[hash].allow };
  }

  listAgents() {
    return Object.keys(this.data.agents || {}).map((hash) => ({
      id: hash.slice(0, 12),
      label: this.data.agents[hash].label,
      allow: this.data.agents[hash].allow || [],
      createdAt: this.data.agents[hash].createdAt || 0
    }));
  }

  removeAgent(idPrefix) {
    const hash = Object.keys(this.data.agents || {}).find((h) => h.indexOf(String(idPrefix || '')) === 0);
    if (!hash) return { ok: false, message: '没有这个令牌' };
    const label = this.data.agents[hash].label;
    delete this.data.agents[hash];
    this._persist();
    return { ok: true, label };
  }

  /** 令牌能否读这个名字 */
  authorize(token, name) {
    const t = String(token || '');
    if (!t.startsWith('obk_')) return false;
    const hash = tokenHash(t);
    const rec = (this.data.agents || {})[hash];
    if (!rec) return false;
    // 逐字节比较，避免用对象键查找的时间差做旁路
    const ok = safeEqual(hash, tokenHash(t));
    if (!ok) return false;
    const allow = rec.allow || [];
    return allow.includes('*') || allow.includes(name);
  }

  /** 令牌的标签，写进访问日志用 */
  agentLabel(token) {
    const rec = (this.data.agents || {})[tokenHash(String(token || ''))];
    return rec ? rec.label : '';
  }
}

module.exports = { KeyStore, encrypt, decrypt, deriveKey, tokenHash, validName, MAX_VALUE };
